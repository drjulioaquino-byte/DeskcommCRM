/**
 * OS TOKENS EFÊMEROS DA IA TÊM PRAZO — MAS O QUE A AUDITORIA CITA FICA (9677).
 *
 * Cada execução de agente cria uma linha em `api_tokens` (`agent-run:<runId>`,
 * prefixo `dsk_run_`, escopo `actor:ai_agent`) e a revoga ao terminar. Nada as
 * apagava. `fn_expurgar_tokens_de_execucao_vencidos` apaga as mortas há 30+ dias,
 * com três guardas que só existem no banco e por isso são medidas aqui:
 *
 *   • token VIVO (sem revogação, dentro do prazo) nunca sai, em idade nenhuma;
 *   • token criado por PESSOA nunca sai, mesmo revogado há anos;
 *   • token que a AUDITORIA cita nunca sai: o FK é `on delete set null`, e o
 *     apagar zeraria em silêncio o `actor_api_token_id` da trilha de 5 anos.
 *
 * Roda em `pnpm test:db` (precisa de Postgres com o baseline aplicado).
 */
import { randomUUID } from "node:crypto";

import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { lastLine, sql } from "./gov-helpers";

const ORG = "96770000-0000-4000-8000-000000000001";
const ORG_2 = "96770000-0000-4000-8000-000000000002";
const USER = "96770000-0000-4000-8000-000000000003";
const FN = "public.fn_expurgar_tokens_de_execucao_vencidos";

const conta = (q: string): number => Number(lastLine(sql(q)));

interface Semente {
  /** Dias desde a revogação (null = não revogado). */
  revogadoHaDias: number | null;
  /** Dias desde o vencimento; negativo = vence no futuro; null = sem prazo. */
  venceuHaDias?: number | null;
  org?: string;
  /** false = token criado por pessoa na tela (nome livre, sem actor:ai_agent). */
  daIa?: boolean;
}

function token(s: Semente): string {
  const org = s.org ?? ORG;
  const run = randomUUID();
  const daIa = s.daIa !== false;
  const nome = daIa ? `agent-run:${run}` : `Integração ${run.slice(0, 8)}`;
  const prefixo = daIa ? `dsk_run_${run.slice(0, 8)}_${run.slice(9, 13)}` : `dsk_${run.slice(0, 8)}`;
  const escopos = daIa
    ? `'["mcp:read","actor:ai_agent","agent_run:${run}","role:ai_operator"]'`
    : `'["mcp:read"]'`;
  const revogado = s.revogadoHaDias === null ? "null" : `now() - interval '${s.revogadoHaDias} days'`;
  const vence =
    s.venceuHaDias === undefined || s.venceuHaDias === null
      ? "null"
      : `now() - interval '${s.venceuHaDias} days'`;
  return lastLine(
    sql(`
      with novo as (
        insert into api_tokens
          (organization_id, created_by, name, prefix, token_hash, scopes, revoked_at, expires_at)
        values ('${org}', '${USER}', '${nome}', '${prefixo}', decode(md5(random()::text), 'hex'),
                ${escopos}::jsonb, ${revogado}, ${vence})
        returning id
      )
      select id from novo;
    `),
  );
}

const existe = (id: string): boolean => conta(`select count(*) from api_tokens where id = '${id}'`) === 1;

beforeAll(() => {
  sql(`
    insert into auth.users (id, email) values ('${USER}', 'poda-9677@invariant.test')
      on conflict (id) do nothing;
    insert into organizations (id, slug, legal_name, display_name) values
      ('${ORG}', 'org-poda-9677', 'Org Poda 9677 LTDA', 'Org 9677'),
      ('${ORG_2}', 'org-poda-9677-b', 'Org Poda 9677 B LTDA', 'Org 9677 B')
      on conflict (id) do nothing;
  `);
});

beforeEach(() => {
  sql(`delete from api_tokens where organization_id in ('${ORG}', '${ORG_2}')`);
});

describe("fn_expurgar_tokens_de_execucao_vencidos — apaga o morto antigo, guarda o resto", () => {
  it("apaga o revogado há 40 dias e guarda o revogado há 10", () => {
    const velho = token({ revogadoHaDias: 40 });
    const recente = token({ revogadoHaDias: 10 });

    expect(conta(`select ${FN}()`)).toBe(1);
    expect([existe(velho), existe(recente)]).toEqual([false, true]);
  });

  it("o vencido sem revogação também é morto: sai depois de 30 dias do vencimento", () => {
    const vencidoHaMuito = token({ revogadoHaDias: null, venceuHaDias: 45 });
    const vencidoOntem = token({ revogadoHaDias: null, venceuHaDias: 1 });

    expect(conta(`select ${FN}()`)).toBe(1);
    expect([existe(vencidoHaMuito), existe(vencidoOntem)]).toEqual([false, true]);
  });

  it("token VIVO nunca sai: sem revogação, sem prazo ou com prazo no futuro", () => {
    const semPrazo = token({ revogadoHaDias: null, venceuHaDias: null });
    const prazoFuturo = token({ revogadoHaDias: null, venceuHaDias: -10 });

    expect(conta(`select ${FN}(30, 10000)`)).toBe(0);
    expect([existe(semPrazo), existe(prazoFuturo)]).toEqual([true, true]);
  });

  it("token criado por PESSOA nunca sai, mesmo revogado há um ano", () => {
    const daPessoa = token({ revogadoHaDias: 365, daIa: false });

    expect(conta(`select ${FN}(30, 10000)`)).toBe(0);
    expect(existe(daPessoa)).toBe(true);
  });

  it("o piso de 30 dias não é furado por knob nenhum", () => {
    const deVinte = token({ revogadoHaDias: 20 });

    expect(conta(`select ${FN}(1, 10000)`)).toBe(0);
    expect(existe(deVinte)).toBe(true);
  });

  it("o lote é respeitado: p_limite 2 apaga 2, e a sobra fica para a próxima rodada", () => {
    const velhos = [40, 41, 42].map((d) => token({ revogadoHaDias: d }));

    // Ordem do dreno: o mais antigo primeiro — 42 e 41 saem, 40 fica.
    expect(conta(`select ${FN}(30, 2)`)).toBe(2);
    expect(velhos.map(existe)).toEqual([true, false, false]);
    expect(conta(`select ${FN}(30, 2)`)).toBe(1);
    expect(velhos.map(existe)).toEqual([false, false, false]);
  });

  it("sem seletor de organização: apaga de TODAS", () => {
    const a = token({ revogadoHaDias: 60 });
    const b = token({ revogadoHaDias: 60, org: ORG_2 });

    expect(conta(`select ${FN}()`)).toBe(2);
    expect([existe(a), existe(b)]).toEqual([false, false]);
  });
});

describe("o token que a auditoria cita fica — a trilha não perde o ator", () => {
  it("revogado há 90 dias e citado em api_audit_log: não sai, e a linha de auditoria segue apontando para ele", () => {
    const citado = token({ revogadoHaDias: 90 });
    const semRastro = token({ revogadoHaDias: 90 });
    const auditoria = lastLine(
      sql(`
        with nova as (
          insert into api_audit_log (organization_id, actor_api_token_id, action, resource_type)
          values ('${ORG}', '${citado}', 'lead.moved', 'crm_lead')
          returning id
        )
        select id from nova;
      `),
    );

    expect(conta(`select ${FN}()`)).toBe(1);
    expect([existe(citado), existe(semRastro)]).toEqual([true, false]);
    expect(lastLine(sql(`select actor_api_token_id from api_audit_log where id = '${auditoria}'`))).toBe(citado);
  });

  it("todo FK que aponta para api_tokens está coberto pela função (tabela nova não passa calada)", () => {
    // Lê do CATÁLOGO, não de uma lista daqui: uma tabela nova com FK para
    // api_tokens que a função não conhecesse teria o vínculo zerado (set null)
    // ou a linha apagada (cascade) em silêncio.
    const referencias = sql(`
      select c.conrelid::regclass::text || '.' || a.attname
        from pg_constraint c
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
       where c.contype = 'f' and c.confrelid = 'public.api_tokens'::regclass
       order by 1;
    `)
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    const corpo = sql(`select prosrc from pg_proc where oid = '${FN}(int,int)'::regprocedure`);

    expect(referencias.length).toBeGreaterThan(0);
    for (const ref of referencias) {
      const [tabela, coluna] = ref.replace(/^public\./, "").split(".");
      expect(corpo, `a função não confere ${ref}`).toMatch(
        new RegExp(`from public\\.${tabela} \\w+ where \\w+\\.${coluna} = t\\.id`),
      );
    }
  });
});

describe("a função não é executável por anon nem authenticated", () => {
  it.each(["anon", "authenticated"])("%s não executa", (papel) => {
    expect(sql(`select has_function_privilege('${papel}', '${FN}(int,int)', 'EXECUTE')`)).toBe("f");
  });

  it("controle positivo: service_role executa", () => {
    expect(sql(`select has_function_privilege('service_role', '${FN}(int,int)', 'EXECUTE')`)).toBe("t");
  });
});

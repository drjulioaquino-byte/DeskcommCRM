/**
 * O CRON PODA OS TOKENS EFÊMEROS DA IA — E A TELA ESCONDE OS ENCERRADOS (9677).
 *
 * Lado TypeScript da migration 9677. O que este arquivo mede:
 *
 *   1. o cron drena `fn_expurgar_tokens_de_execucao_vencidos` pelo MESMO laço
 *      das irmãs, com 30 dias (padrão = piso, sem knob de ambiente);
 *   2. rodada que só apagou token ainda audita (`houveEfeito`);
 *   3. o corpo do SQL do baseline é LITERALMENTE o da migration, e o padrão e o
 *      piso do SQL são os números de `lib/retencao/politica.ts`;
 *   4. a regra da tela (`ehExecucaoDaIaEncerrada`) só esconde token de execução
 *      da IA já encerrado — nunca o de pessoa, nunca o vivo.
 *
 * O comportamento no Postgres (o que a auditoria cita fica, o vivo fica, o de
 * pessoa fica) está em `tests/invariants/poda-dos-tokens-de-execucao-da-ia.test.ts`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { type PodaDb, houveEfeito, podarHistorico } from "@/app/api/v1/cron/data-retention/route";
import { ehExecucaoDaIaEncerrada } from "@/lib/api-tokens/execucao-da-ia";
import {
  RETENCAO_TOKENS_DE_EXECUCAO_DIAS_PADRAO,
  RETENCAO_TOKENS_DE_EXECUCAO_DIAS_PISO,
} from "@/lib/retencao/politica";

vi.mock("@/lib/env", () => ({
  env: { INTERNAL_CRON_SECRET: "segredo", INTERNAL_SECRET: "" },
}));
vi.mock("@/lib/audit", () => ({ audit: vi.fn(async () => undefined) }));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    rpc: async () => ({ data: 0, error: null }),
    from: () => ({
      delete: () => ({ lt: () => ({ select: () => ({ order: () => ({ limit: async () => ({ data: [], error: null }) }) }) }) }),
    }),
  }),
}));

const FN = "fn_expurgar_tokens_de_execucao_vencidos";
const RAIZ = join(__dirname, "..", "..");
const BASELINE = readFileSync(join(RAIZ, "supabase", "baseline.sql"), "utf8");
const MIGRATION = readFileSync(
  join(RAIZ, "supabase", "migrations", "20261221004500_9677_poda_dos_tokens_de_execucao_da_ia.sql"),
  "utf8",
);

function bancoGravador(devolve: Record<string, number[]> = {}): {
  db: PodaDb;
  chamadas: { nome: string; dias: number }[];
} {
  const chamadas: { nome: string; dias: number }[] = [];
  const restante = Object.fromEntries(Object.entries(devolve).map(([k, v]) => [k, [...v]]));
  const db: PodaDb = {
    async rpc(nome, args) {
      chamadas.push({ nome, dias: args.p_retencao_dias });
      return { data: restante[nome]?.shift() ?? 0, error: null };
    },
    async apagarRascunhos() {
      return { data: 0, error: null };
    },
    async enfileirarMidia() {
      return { data: { vencidas: 0, orfas: 0 }, error: null };
    },
  };
  return { db, chamadas };
}

describe("o cron drena os tokens efêmeros da IA", () => {
  it("uma chamada com 30 dias, e o número no relatório", async () => {
    const { db, chamadas } = bancoGravador();
    const r = await podarHistorico(db, {});

    expect(chamadas.filter((c) => c.nome === FN)).toEqual([{ nome: FN, dias: 30 }]);
    expect(r.retencao_tokens_de_execucao_dias).toBe(30);
    expect(r.tokens_de_execucao_apagados).toBe(0);
  });

  it("rodada que só apagou token audita; sem nada apagado, não", async () => {
    const { db } = bancoGravador({ [FN]: [4] });
    const r = await podarHistorico(db, {});
    expect(r.tokens_de_execucao_apagados).toBe(4);
    expect(houveEfeito(r)).toBe(true);

    expect(houveEfeito(await podarHistorico(bancoGravador().db, {}))).toBe(false);
  });

  it("a falha da poda é NOMEADA e não derruba as irmãs", async () => {
    const { db, chamadas } = bancoGravador();
    const original = db.rpc.bind(db);
    db.rpc = async (nome, args) => {
      if (nome === FN) return { data: null, error: { message: "permission denied" } };
      return original(nome, args);
    };
    const r = await podarHistorico(db, {});
    expect(r.falhas).toEqual([expect.stringContaining(FN)]);
    expect(chamadas.some((c) => c.nome === "fn_expurgar_ritmo_de_envio_vencido")).toBe(true);
  });
});

describe("o SQL: forma da família e mesmos números do TypeScript", () => {
  function corpo(fonte: string): string {
    const i = fonte.lastIndexOf(`create or replace function public.${FN}(`);
    expect(i, `INSTRUMENTO: ${FN} ausente`).toBeGreaterThan(-1);
    return fonte.slice(i, fonte.indexOf("$$;", i));
  }

  it("o corpo do baseline é o MESMO da migration", () => {
    expect(corpo(BASELINE)).toBe(corpo(MIGRATION));
  });

  it("definer, sem seletor de linha, piso no corpo igual ao TypeScript", () => {
    const c = corpo(BASELINE);
    expect(c).toContain("security definer");
    expect(c).toContain("set search_path = public, pg_temp");
    expect(c).toMatch(
      new RegExp(
        `create or replace function public\\.${FN}\\(\\s*p_retencao_dias int default null,\\s*p_limite int default null\\s*\\)`,
      ),
    );
    expect(c).toContain(
      `greatest(coalesce(p_retencao_dias, ${RETENCAO_TOKENS_DE_EXECUCAO_DIAS_PADRAO}), ${RETENCAO_TOKENS_DE_EXECUCAO_DIAS_PISO})`,
    );
    expect(c).toContain("limit v_limite");
  });

  it("só token de execução da IA entra, e nunca o que a auditoria cita", () => {
    const c = corpo(BASELINE);
    expect(c).toContain("t.name like 'agent-run:%'");
    expect(c).toContain("t.scopes ? 'actor:ai_agent'");
    expect(c).toContain("not exists (select 1 from public.api_audit_log a where a.actor_api_token_id = t.id)");
  });

  it("todo FK para api_tokens declarado no baseline é conferido pela função", () => {
    // O catálogo real é medido em test:db; aqui, o texto — que roda em todo
    // test:unit. Tabela nova com FK para api_tokens reprova até entrar na função.
    const c = corpo(BASELINE);
    const fks = [
      ...BASELINE.matchAll(/"?(\w+)"?\s+"?uuid"?(?:\s+not null)?(?:\s+unique)?\s+references\s+"?public"?\."?api_tokens"?/gi),
    ].map((m) => m[1]);
    expect(fks.length).toBeGreaterThanOrEqual(3);
    for (const coluna of fks) expect(c, `a função não confere ${coluna}`).toContain(`.${coluna} = t.id`);
    expect(c).toContain("a.actor_api_token_id = t.id");
  });

  it("revogada das origens públicas e concedida só ao servidor, nos DOIS artefatos", () => {
    for (const fonte of [BASELINE, MIGRATION]) {
      expect(fonte).toContain(`revoke execute on function public.${FN}(int,int) from public, anon, authenticated;`);
      expect(fonte).toContain(`grant  execute on function public.${FN}(int,int) to service_role;`);
    }
  });
});

describe("a tela esconde só a execução da IA encerrada", () => {
  const agora = Date.parse("2026-12-21T12:00:00Z");
  const base = { name: "agent-run:0e24936d-d490-4c35-b175-55123d9b726c", revoked_at: null, expires_at: null };

  it("revogada → esconde", () => {
    expect(ehExecucaoDaIaEncerrada({ ...base, revoked_at: "2026-12-19T00:00:00Z" }, agora)).toBe(true);
  });

  it("vencida sem revogação → esconde; ainda no prazo → mostra", () => {
    expect(ehExecucaoDaIaEncerrada({ ...base, expires_at: "2026-12-21T11:59:00Z" }, agora)).toBe(true);
    expect(ehExecucaoDaIaEncerrada({ ...base, expires_at: "2026-12-21T12:04:00Z" }, agora)).toBe(false);
  });

  it("token de pessoa revogado → mostra (só a execução da IA sai da lista)", () => {
    expect(
      ehExecucaoDaIaEncerrada({ name: "Integração de leitura", revoked_at: "2026-01-01T00:00:00Z", expires_at: null }, agora),
    ).toBe(false);
  });
});

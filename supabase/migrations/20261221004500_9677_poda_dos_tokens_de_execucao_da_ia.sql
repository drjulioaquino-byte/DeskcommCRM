-- manifest: Os tokens efêmeros das execuções da IA (`agent-run:<runId>`, prefixo `dsk_run_`, escopo `actor:ai_agent`, criados por `lib/ai/runtime/mcp_token.ts` e revogados no fim da execução) ganham poda: o cron diário `data-retention` apaga os que estão revogados ou vencidos há mais de 30 dias (piso de 30 no corpo, lote com teto 10000) E que nenhuma linha cita — `api_audit_log.actor_api_token_id`, `conversation_drafts.created_by_api_token_id`, `calendar_appointments.outcome_api_token_id` e `mcp_oauth_concessoes.api_token_id`. O token citado pela auditoria fica, porque apagá-lo poria NULL no `actor_api_token_id` (FK `on delete set null`) e a trilha de 5 anos perderia qual execução fez a ação. Token ativo e token criado por pessoa nunca entram. Índice parcial em `api_audit_log (actor_api_token_id)` para o `not exists` não varrer a auditoria inteira. Função definer, execute só para service_role. Apêndice idempotente espelhado no baseline.
--
-- Por que existe: cada execução de agente de IA cria uma
-- linha em `api_tokens` e a revoga ao terminar. Nada apagava essas linhas, e a
-- tela Configurações › Tokens de API listava todas — dezenas por dia de
-- atividade. O volume em bytes é pequeno; o incômodo é a lista sem fim.
--
-- O que esta poda NÃO faz, de propósito:
--   - não toca token sem `revoked_at` e ainda dentro do `expires_at`;
--   - não toca token criado por pessoa na tela (nome livre, sem `actor:ai_agent`);
--   - não apaga token que a auditoria, um rascunho, um comparecimento ou uma
--     concessão OAuth citam. Esses continuam no banco e só saem da lista padrão
--     da tela (filtro no cliente).

-- O `not exists` na auditoria é por linha candidata. Sem índice na coluna, cada
-- lote varreria `api_audit_log` inteira (a maior tabela que cresce sozinha).
-- Parcial: a maioria das linhas de auditoria tem ator humano e coluna nula.
create index if not exists idx_api_audit_log_actor_api_token_id
  on public.api_audit_log (actor_api_token_id)
  where actor_api_token_id is not null;

create or replace function public.fn_expurgar_tokens_de_execucao_vencidos(
  p_retencao_dias int default null,
  p_limite int default null
) returns int
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  -- 30 = padrão e piso (RETENCAO_TOKENS_DE_EXECUCAO_DIAS_PADRAO/_PISO em
  -- lib/retencao/politica.ts). Repetido aqui porque a função vale para quem
  -- não passa pelo TypeScript (um `psql` na mão).
  v_dias int := greatest(coalesce(p_retencao_dias, 30), 30);
  v_limite int := least(greatest(coalesce(p_limite, 1000), 1), 10000);
  v_corte timestamptz := now() - make_interval(days => v_dias);
  v_apagadas int;
begin
  -- O token morreu no MENOR entre revogação e vencimento (`least` ignora nulo).
  -- Token sem nenhum dos dois é ativo e fica de fora: `least(null, null)` é
  -- nulo e a comparação é falsa. O corte vai no `where` ANTES do `limit`.
  with vencidos as (
    select t.id from public.api_tokens t
     where t.name like 'agent-run:%'
       and t.prefix like 'dsk\_run\_%'
       and t.scopes ? 'actor:ai_agent'
       and least(t.revoked_at, t.expires_at) < v_corte
       and not exists (select 1 from public.api_audit_log a where a.actor_api_token_id = t.id)
       and not exists (select 1 from public.conversation_drafts d where d.created_by_api_token_id = t.id)
       and not exists (select 1 from public.calendar_appointments c where c.outcome_api_token_id = t.id)
       and not exists (select 1 from public.mcp_oauth_concessoes o where o.api_token_id = t.id)
     order by least(t.revoked_at, t.expires_at)
     limit v_limite
  )
  delete from public.api_tokens t using vencidos v where t.id = v.id;
  get diagnostics v_apagadas = row_count;
  return v_apagadas;
end;
$$;
revoke execute on function public.fn_expurgar_tokens_de_execucao_vencidos(int,int) from public, anon, authenticated;
grant  execute on function public.fn_expurgar_tokens_de_execucao_vencidos(int,int) to service_role;

notify pgrst, 'reload schema';

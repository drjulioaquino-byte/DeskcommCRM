/**
 * Token efêmero de uma execução da IA que já acabou (`lib/ai/runtime/mcp_token.ts`
 * cria um por execução e o revoga no fim). Eles somavam dezenas por dia na lista
 * e escondiam os tokens que alguém criou de propósito; por isso a lista padrão os
 * esconde e um botão os mostra. Os de 30+ dias que a auditoria não cita são
 * apagados pelo cron `data-retention` (migration 9677) — os citados ficam no
 * banco e continuam alcançáveis por este botão.
 */
export function ehExecucaoDaIaEncerrada(
  tok: { name: string; revoked_at: string | null; expires_at: string | null },
  agora: number = Date.now(),
): boolean {
  if (!tok.name.startsWith("agent-run:")) return false;
  if (tok.revoked_at) return true;
  return tok.expires_at !== null && new Date(tok.expires_at).getTime() <= agora;
}

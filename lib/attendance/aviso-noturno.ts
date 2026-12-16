/**
 * Aviso de lead encaminhado DE MADRUGADA espera o dia clarear.
 *
 * Pedido do Darlei (15/12/2026). O caso real: um lead do Piratininga escreveu
 * à 01h36 e de novo às 02h40, a IA encaminhou às 02h42 e o Gilvam recebeu o
 * aviso no WhatsApp dele às 02h42, acordando. O próprio lead tinha escrito
 * "não é hora de ver nada".
 *
 * Só o handoff da IA (`assignAndNotify`) avisava sem olhar o relógio: o resgate
 * de parados, o "Favor LIGAR" e o SLA já rodam só dentro do expediente. Por
 * isso a trava é opcional em `notifyAssigneeNewLead` e só o handoff liga.
 *
 * Como funciona:
 *   - entre `MADRUGADA_INICIO` e `MADRUGADA_FIM` (horário de Brasília) o aviso
 *     NÃO sai: vira uma linha `attendance.aviso_adiado` no event_log, pendente;
 *   - a atribuição acontece na hora, igual antes: a conversa já tem dono e a IA
 *     já diz ao lead o nome do corretor. Só o aviso espera;
 *   - o cron de atendimento (1 tick/min, 24h) chama `liberarAvisosAdiados`, que
 *     fora da madrugada manda os pendentes, com uma linha dizendo a que horas o
 *     lead foi encaminhado.
 *
 * O event-log-drain só puxa tipos com handler registrado, então esta linha
 * pendente não é consumida por engano por outro worker.
 *
 * ⚠️ Lição do 01/09 e do 09/09: cada aviso ACORDA uma pessoa e fila grande
 * escoa em rajada. Por isso o teto por tick. Uma noite normal da Avant tem
 * poucos encaminhamentos, mas um apagão de cron pode acumular.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

export const FUSO = "America/Sao_Paulo";
/** Começo da madrugada, inclusive. */
export const MADRUGADA_INICIO = "22:00";
/** Fim da madrugada, exclusive: às 08:00 os avisos já saem. */
export const MADRUGADA_FIM = "08:00";
/** Avisos liberados por tick do cron. */
export const TETO_POR_TICK = 10;
/** Tentativas de envio antes de desistir (sessão caída às 08h, por ex.). */
export const MAX_TENTATIVAS = 3;

export const EVENTO_AVISO_ADIADO = "attendance.aviso_adiado";

/** "HH:MM" do relógio de Brasília. */
function horaEmBrasilia(at: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: FUSO,
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(at);
  // en-US com hour12:false escreve meia-noite como "24".
  const h = (parts.find((p) => p.type === "hour")?.value ?? "00").replace(/^24$/, "00");
  const m = parts.find((p) => p.type === "minute")?.value ?? "00";
  return `${h}:${m}`;
}

/** true entre 22:00 e 07:59 de Brasília. Pura, pra teste. */
export function ehMadrugada(at: Date): boolean {
  const cur = horaEmBrasilia(at);
  return cur >= MADRUGADA_INICIO || cur < MADRUGADA_FIM;
}

/**
 * Linha que abre o aviso liberado de manhã. O corretor precisa saber que o lead
 * NÃO acabou de chegar: ele escreveu de madrugada e já ouviu da IA que seria
 * chamado.
 */
export function observacaoDoAvisoAdiado(encaminhadoEm: Date, observacaoOriginal: string | null): string {
  const linha = `Encaminhado às ${horaEmBrasilia(encaminhadoEm)}, de madrugada. O aviso esperou até agora.`;
  const resto = observacaoOriginal?.trim();
  return resto ? `${linha}\n${resto}` : linha;
}

export interface AvisoAdiado {
  id: string;
  organizationId: string;
  conversationId: string;
  assigneeUserId: string;
  kind: "assigned" | "reassigned";
  observacao: string | null;
  encaminhadoEm: Date;
  tentativas: number;
}

/** Grava o aviso pra depois. false quando não conseguiu (aí quem chamou manda na hora). */
export async function adiarAviso(
  admin: SupabaseClient,
  args: {
    organizationId: string;
    conversationId: string;
    assigneeUserId: string;
    kind: "assigned" | "reassigned";
    observacao: string | null;
  },
  agora: Date = new Date(),
): Promise<boolean> {
  const { error } = await admin.from("event_log").insert({
    organization_id: args.organizationId,
    event_type: EVENTO_AVISO_ADIADO,
    entity_kind: "conversation",
    entity_id: args.conversationId,
    status: "pending",
    payload: {
      conversation_id: args.conversationId,
      assignee_user_id: args.assigneeUserId,
      kind: args.kind,
      observacao: args.observacao,
      encaminhado_em: agora.toISOString(),
    },
  });
  if (error) {
    logger.warn("[attendance.aviso-noturno] falha ao adiar, aviso sai agora", {
      error: error.message,
      conversation_id: args.conversationId,
    });
    return false;
  }
  return true;
}

/** O que a liberação precisa do banco. Interface pra testar sem Supabase. */
export interface RepoAvisos {
  pendentes(limite: number): Promise<AvisoAdiado[]>;
  /** CAS pending→processing. false se outro tick já pegou. */
  reservar(id: string): Promise<boolean>;
  donoAtual(organizationId: string, conversationId: string): Promise<string | null>;
  concluir(
    id: string,
    status: "done" | "dead" | "pending",
    detalhe: string,
    tentativas: number,
  ): Promise<void>;
}

export type EnviarAviso = (aviso: AvisoAdiado, observacao: string) => Promise<boolean>;

export interface LiberacaoResumo {
  liberados: number;
  descartados: number;
  falhas: number;
  segurando: boolean;
}

export async function liberarAvisosAdiados(
  repo: RepoAvisos,
  enviar: EnviarAviso,
  agora: Date = new Date(),
): Promise<LiberacaoResumo> {
  const resumo: LiberacaoResumo = { liberados: 0, descartados: 0, falhas: 0, segurando: false };
  if (ehMadrugada(agora)) {
    resumo.segurando = true;
    return resumo;
  }

  const fila = await repo.pendentes(TETO_POR_TICK);
  for (const aviso of fila) {
    if (!(await repo.reservar(aviso.id))) continue;

    // A conversa mudou de mão durante a noite (gerente reatribuiu, por ex.):
    // avisar o corretor antigo seria mandar ele atrás de um lead que não é dele.
    const dono = await repo.donoAtual(aviso.organizationId, aviso.conversationId);
    if (dono !== aviso.assigneeUserId) {
      await repo.concluir(aviso.id, "done", dono ? "dono_mudou" : "sem_dono", aviso.tentativas);
      resumo.descartados += 1;
      continue;
    }

    const tentativas = aviso.tentativas + 1;
    let enviado = false;
    try {
      enviado = await enviar(aviso, observacaoDoAvisoAdiado(aviso.encaminhadoEm, aviso.observacao));
    } catch {
      enviado = false;
    }
    if (enviado) {
      await repo.concluir(aviso.id, "done", "enviado", tentativas);
      resumo.liberados += 1;
    } else {
      await repo.concluir(aviso.id, tentativas >= MAX_TENTATIVAS ? "dead" : "pending", "falhou", tentativas);
      resumo.falhas += 1;
    }
  }
  return resumo;
}

export function repoAvisosSupabase(admin: SupabaseClient): RepoAvisos {
  return {
    async pendentes(limite) {
      const { data, error } = await admin
        .from("event_log")
        .select("id, organization_id, payload, attempts, created_at")
        .eq("event_type", EVENTO_AVISO_ADIADO)
        .eq("status", "pending")
        .order("created_at", { ascending: true })
        .limit(limite);
      if (error) throw new Error(`aviso-noturno: leitura falhou: ${error.message}`);
      return (data ?? []).flatMap((r) => {
        const row = r as {
          id: string;
          organization_id: string;
          attempts: number;
          created_at: string;
          payload: Record<string, unknown>;
        };
        const p = row.payload ?? {};
        const conv = typeof p.conversation_id === "string" ? p.conversation_id : null;
        const dono = typeof p.assignee_user_id === "string" ? p.assignee_user_id : null;
        if (!conv || !dono) return [];
        return [
          {
            id: row.id,
            organizationId: row.organization_id,
            conversationId: conv,
            assigneeUserId: dono,
            kind: p.kind === "reassigned" ? "reassigned" : "assigned",
            observacao: typeof p.observacao === "string" ? p.observacao : null,
            encaminhadoEm: new Date(typeof p.encaminhado_em === "string" ? p.encaminhado_em : row.created_at),
            tentativas: row.attempts ?? 0,
          } satisfies AvisoAdiado,
        ];
      });
    },
    async reservar(id) {
      const { data } = await admin
        .from("event_log")
        .update({ status: "processing", updated_at: new Date().toISOString() })
        .eq("id", id)
        .eq("status", "pending")
        .select("id")
        .maybeSingle();
      return !!data;
    },
    async donoAtual(organizationId, conversationId) {
      const { data } = await admin
        .from("conversations")
        .select("assigned_to_user_id")
        .eq("id", conversationId)
        .eq("organization_id", organizationId)
        .maybeSingle();
      return (data as { assigned_to_user_id: string | null } | null)?.assigned_to_user_id ?? null;
    },
    async concluir(id, status, detalhe, tentativas) {
      await admin
        .from("event_log")
        .update({
          status,
          attempts: tentativas,
          last_error: detalhe === "falhou" ? "envio do aviso falhou" : null,
          metadata: { resultado: detalhe, em: new Date().toISOString() },
          updated_at: new Date().toISOString(),
        })
        .eq("id", id);
    },
  };
}

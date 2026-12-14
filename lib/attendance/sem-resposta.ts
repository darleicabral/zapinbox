/**
 * Lead que parou de responder a IA vai pro corretor LIGAR.
 *
 * Pedido do Darlei (14/12/2026): "Preciso que seja encaminhado ao corretor caso
 * o lead não responda a IA em até 15min. Com isso passamos a diminuir a
 * interação via follow-up." O aviso ao corretor diz exatamente
 * "Cliente não interagiu via mensagem. Favor LIGAR".
 *
 * Por que mora DENTRO da varredura do follow-up (followup.ts) e não no sweep de
 * atendimento: a 1ª etapa da cadência da Avant também vence aos 15 min. Duas
 * varreduras separadas disputariam o mesmo minuto e o lead podia levar
 * "Oi, ainda tá por aí?" no instante em que o corretor era mandado ligar. Dentro
 * da mesma passada o encaminhamento vem ANTES do toque, e a conversa atribuída
 * sai da cadência pela trava que já existe (`assigned_to_user_id`). E herda de
 * graça todas as travas que a cadência levou três meses pra acertar: recusa,
 * contato bloqueado/interno, humano que já respondeu, conversa anterior à
 * ativação, expediente e a trava de acervo.
 *
 * O bot NÃO é silenciado. O corretor vai ligar, mas se o lead voltar a escrever
 * no número compartilhado alguém precisa responder, e o corretor não volta ao
 * CRM. Medido na Avant (21 dias até 14/12/2026): de 97 leads que ficaram 15+ min
 * calados depois da resposta do bot, 34 voltaram a escrever depois, 11 deles na
 * mesma hora. Com o bot calado, esses 34 falariam com o vazio. Se ele depois
 * encaminhar de novo, `assignAndNotify` avisa o MESMO corretor (dono não muda).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { logger } from "@/lib/logger";

import { notifyAssigneeNewLead } from "./notify";
import { corretorQueJaAtendeu } from "./quem-atendia";
import { pickNextAssignee } from "./rotation";

/** Silêncio do lead, contado da última resposta da IA, que manda pro corretor. */
export const ENCAMINHAR_SEM_RESPOSTA_MIN = 15;

/**
 * Trava de acervo (lição de 03/09/2026, 116 mensagens em 5 min): conversa
 * calada há mais que isso não é "lead que sumiu agora", é estoque. Mesma régua
 * da estreia da cadência. Conta a idade EFETIVA: quem sumiu de madrugada é
 * encaminhado na abertura do expediente, não descartado.
 */
export const IDADE_MAX_PARA_ENCAMINHAR_MIN = 180;

/**
 * Teto de idade REAL, que a idade efetiva não substitui.
 *
 * Medido antes do deploy (14/12/2026, 06:39): só com a idade efetiva, às 9h a
 * abertura do expediente zera a conta e 186 conversas paradas há SEMANAS
 * passariam, em lotes de 10 por minuto. 72h cobre o lead da sexta à noite
 * encaminhado na segunda de manhã (63h); acima disso é acervo e não acorda
 * corretor. Com o teto, a primeira passada pegaria 4.
 */
export const IDADE_REAL_MAX_PARA_ENCAMINHAR_MIN = 72 * 60;

/** Cada encaminhamento acorda um corretor. Fila maior escoa nos próximos tiques. */
export const TETO_ENCAMINHAR_POR_TICK = 10;

/**
 * Está na hora de mandar pro corretor? Pura, pra ser testável.
 *
 * @param minDesdeRespostaDaIa minutos desde a última resposta de verdade da IA
 *   (toque de cadência não conta), que veio depois da última fala do lead.
 * @param minutosDesdeAberturaMin minutos desde a abertura do expediente, ou null.
 */
export function deveEncaminharSemResposta(ctx: {
  minDesdeRespostaDaIa: number;
  minutosDesdeAberturaMin: number | null;
}): boolean {
  if (ctx.minDesdeRespostaDaIa < ENCAMINHAR_SEM_RESPOSTA_MIN) return false;
  if (ctx.minDesdeRespostaDaIa > IDADE_REAL_MAX_PARA_ENCAMINHAR_MIN) return false;
  const idadeEfetiva =
    ctx.minutosDesdeAberturaMin == null
      ? ctx.minDesdeRespostaDaIa
      : Math.min(ctx.minDesdeRespostaDaIa, ctx.minutosDesdeAberturaMin);
  return idadeEfetiva <= IDADE_MAX_PARA_ENCAMINHAR_MIN;
}

export type DecisaoSemResposta = "esperar" | "encaminhar" | "cadencia";

/**
 * O que a varredura do follow-up faz com a conversa, antes de pensar em etapa.
 *
 *  - "esperar": ainda é a vez do lead, ou o teto da passada encheu. NADA sai,
 *    nem toque. A etapa conta da fala DO LEAD e o encaminhamento da resposta da
 *    IA, que sai segundos depois: sem isto o toque de 15 min venceria primeiro e
 *    o lead levaria "ainda tá por aí?" um minuto antes de o corretor ser mandado
 *    ligar.
 *  - "encaminhar": manda pro corretor.
 *  - "cadencia": rodízio desligado, ou conversa velha demais pra acordar um
 *    corretor. Segue a regra antiga da cadência.
 */
export function decidirSemResposta(ctx: {
  encaminharLigado: boolean;
  minDesdeRespostaDaIa: number;
  minutosDesdeAberturaMin: number | null;
  encaminhadosNestaPassada: number;
}): DecisaoSemResposta {
  if (!ctx.encaminharLigado) return "cadencia";
  if (ctx.minDesdeRespostaDaIa < ENCAMINHAR_SEM_RESPOSTA_MIN) return "esperar";
  if (!deveEncaminharSemResposta(ctx)) return "cadencia";
  if (ctx.encaminhadosNestaPassada >= TETO_ENCAMINHAR_POR_TICK) return "esperar";
  return "encaminhar";
}

/**
 * Atribui a conversa e manda o aviso de LIGAR. Devolve o corretor, ou null se
 * ninguém ficou com ela (sem elegível, ou outra passada atribuiu antes).
 * Nunca lança.
 */
export async function encaminharSemResposta(
  admin: SupabaseClient,
  args: { organizationId: string; conversationId: string; now: Date; minSemResposta: number },
): Promise<string | null> {
  try {
    // "O lead nunca deve passar adiante" (04/09/2026): quem já falou com ele
    // pelo próprio aparelho tem preferência sobre o rodízio.
    const jaAtendia = await corretorQueJaAtendeu(admin, args.organizationId, args.conversationId);
    const corretor = jaAtendia ?? (await pickNextAssignee(admin, args.organizationId, {}));
    if (!corretor) return null;

    // CAS: só atribui se ainda estiver sem dono. Protege da corrida com o
    // handoff do bot e com a atribuição manual no mesmo segundo.
    const { data: aplicado, error } = await admin
      .from("conversations")
      .update({
        assigned_to_user_id: corretor,
        assigned_at: args.now.toISOString(),
        assignment_passes: 1,
      })
      .eq("id", args.conversationId)
      .eq("organization_id", args.organizationId)
      .is("assigned_to_user_id", null)
      .select("id")
      .maybeSingle();
    if (error || !aplicado) return null;

    try {
      await admin.rpc("emit_event" as never, {
        p_event_type: "attendance.sem_resposta",
        p_entity_kind: "conversation",
        p_entity_id: args.conversationId,
        p_payload: {
          conversation_id: args.conversationId,
          to_user_id: corretor,
          devolvido_a_quem_atendia: !!jaAtendia,
          sem_resposta_min: Math.round(args.minSemResposta),
        },
        p_metadata: { source: "inactivity-followup" },
        p_organization_id: args.organizationId,
      } as never);
    } catch {
      /* event_log best-effort */
    }

    // AWAIT, nunca `void`: aviso solto em serverless morre com a função.
    await notifyAssigneeNewLead(admin, {
      organizationId: args.organizationId,
      conversationId: args.conversationId,
      assigneeUserId: corretor,
      kind: "sem_resposta",
    });
    return corretor;
  } catch (err) {
    logger.warn("[attendance.sem-resposta] falhou", {
      organization_id: args.organizationId,
      conversation_id: args.conversationId,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

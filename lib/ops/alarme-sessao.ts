/**
 * O alarme de WhatsApp caído: avisar quando a sessão WAHA principal de um
 * tenant sai de WORKING e não volta.
 *
 * 🚨 30/11 e 14/12/2026 — o WhatsApp de Avant e Itaville caiu duas vezes com
 * erro 405 (o WhatsApp passou a exigir versão nova do WAHA). Nas duas vezes
 * ninguém soube por horas: o robô ficou mudo e os avisos aos corretores, que
 * saem pelo MESMO número, pararam junto. Em 14/12 caiu às 01h09 e só foi
 * descoberto às 06h55, por acaso. A cura (atualizar a imagem do WAHA na VPS)
 * é rápida; o que faltava era alguém saber que caiu.
 *
 * Por isso o aviso NÃO sai pelo WhatsApp. O alarme de runs (alarme-runs.ts)
 * manda pelo WAHA, e com a sessão caída ele não tem por onde sair. Aqui os
 * canais são independentes do WhatsApp: push no PWA, e-mail (Resend) e
 * Sentry. Qualquer um que entregue basta.
 *
 * Também não confia em /api/v1/health, que responde "healthy" com sessão
 * FAILED. A fonte é `channel_sessions.status`, que o webhook do WAHA atualiza
 * a cada `session.status`.
 *
 * Regras, e o motivo de cada uma:
 *
 *  1. SÓ NA MUDANÇA. O estado de cada sessão fica no event_log (fora →
 *     alarmada → voltou) e a varredura só grava quando o estado muda. Um tique
 *     por minuto não pode virar um e-mail por minuto nem uma linha por minuto.
 *
 *  2. TOLERÂNCIA DE 10 MINUTOS. Restart do WAHA passa por STARTING e volta em
 *     segundos; isso não é queda. O relógio começa quando a varredura VÊ a
 *     sessão fora, e não em `last_status_change_at`, porque esse campo é
 *     regravado a cada evento de status, inclusive repetido: uma sessão que
 *     oscila FAILED → STARTING → FAILED zeraria o relógio para sempre.
 *
 *  3. AVISA DE NOVO QUANDO VOLTA. Quem recebeu "caiu" precisa saber que
 *     acabou. Queda curta, que voltou antes de alarmar, fecha calada.
 *
 *  4. SÓ A SESSÃO PRINCIPAL. Há sessões antigas abandonadas em FAILED/STOPPED
 *     (org_4b5162b2, org_bd014ed4_eded0f, org_df5652fa...) e sessões novas em
 *     SCAN_QR_CODE que nunca foram usadas. Sessão "principal" é a que trafegou
 *     mensagem nos últimos dias. É uma regra de dado e não uma lista de nomes,
 *     para não precisar de manutenção a cada sessão nova ou abandonada.
 *
 *  5. 24 HORAS. Diferente do alarme de runs, que respeita o expediente: a
 *     queda de 14/12 foi à 01h09, e quanto antes alguém souber, antes os leads
 *     da manhã são atendidos. E-mail não acorda ninguém; o push, cada um regula
 *     no próprio aparelho.
 *
 *  6. LEITURA QUE FALHA NÃO É ZERO. Se o estado ou a lista de sessões não
 *     puder ser lido, a varredura não decide nada naquele tique.
 */
import * as Sentry from "@sentry/nextjs";
import type { SupabaseClient } from "@supabase/supabase-js";

import { sendEmail } from "@/lib/email/resend";
import { logger } from "@/lib/logger";
import { sendPushToUser } from "@/lib/push/send";

/** Quanto tempo fora de WORKING antes de alarmar. Restart do WAHA cabe aqui. */
export const TOLERANCIA_MIN = 10;
/** Sessão que trafegou mensagem nesse prazo é a principal do tenant. */
export const JANELA_PRINCIPAL_DIAS = 7;
/** Até onde olhar o histórico de estado no event_log. */
export const JANELA_ESTADO_DIAS = 30;

export const EVENTO_FORA = "ops.sessao_fora";
export const EVENTO_ALARMADA = "ops.sessao_alarmada";
export const EVENTO_VOLTOU = "ops.sessao_voltou";
const EVENTOS = [EVENTO_FORA, EVENTO_ALARMADA, EVENTO_VOLTOU] as const;

export type TipoEstado = "fora" | "alarmada" | "voltou";

export interface Estado {
  tipo: TipoEstado;
  /** Quando o evento foi gravado. */
  em: Date;
  /** Quando a varredura viu a sessão fora pela primeira vez nesta queda. */
  foraDesde: Date | null;
}

export interface SessaoLinha {
  id: string;
  organization_id: string;
  waha_session_name: string;
  status: string | null;
  phone_number: string | null;
}

export type Acao =
  | "nada"
  /** Sessão acabou de ser vista fora: começa o relógio (se for principal). */
  | "abrir"
  /** Fora há mais que a tolerância: avisa. */
  | "alarmar"
  /** Voltou antes de alarmar: fecha calado. */
  | "fechar"
  /** Voltou depois de alarmar: avisa que voltou. */
  | "avisar_volta";

/**
 * A decisão, separada do banco pra ser testável: dado o último estado gravado
 * e o status atual, o que fazer neste tique.
 */
export function decidir(estado: Estado | null, status: string | null, agora: Date): Acao {
  const ativa = status === "WORKING";

  if (ativa) {
    if (estado?.tipo === "alarmada") return "avisar_volta";
    if (estado?.tipo === "fora") return "fechar";
    return "nada";
  }

  // Fora de WORKING (FAILED, STOPPED, SCAN_QR_CODE, STARTING, ou nulo).
  if (!estado || estado.tipo === "voltou") return "abrir";
  if (estado.tipo === "alarmada") return "nada";

  const desde = (estado.foraDesde ?? estado.em).getTime();
  return agora.getTime() - desde >= TOLERANCIA_MIN * 60_000 ? "alarmar" : "nada";
}

export interface Aviso {
  tipo: "caiu" | "voltou";
  sessao: SessaoLinha;
  foraDesde: Date;
  agora: Date;
}

/** Devolve os canais que aceitaram o aviso (vazio = ninguém foi avisado). */
export type Avisar = (aviso: Aviso) => Promise<string[]>;

export interface EventoNovo {
  organization_id: string;
  event_type: (typeof EVENTOS)[number];
  entity_id: string;
  payload: Record<string, unknown>;
}

/** O que a varredura precisa do banco. `null` = a leitura falhou. */
export interface Repo {
  sessoes(): Promise<SessaoLinha[] | null>;
  estados(desde: Date): Promise<Map<string, Estado> | null>;
  teveMovimento(sessao: SessaoLinha, desde: Date): Promise<boolean | null>;
  gravar(evento: EventoNovo): Promise<boolean>;
}

export interface AlarmeSessaoSummary {
  sessoes: number;
  abertas: number;
  alarmes: number;
  voltas: number;
  detalhes: string[];
  errors: string[];
}

export async function varrerSessoes(
  repo: Repo,
  avisar: Avisar,
  opts: { now?: Date } = {},
): Promise<AlarmeSessaoSummary> {
  const agora = opts.now ?? new Date();
  const resumo: AlarmeSessaoSummary = {
    sessoes: 0,
    abertas: 0,
    alarmes: 0,
    voltas: 0,
    detalhes: [],
    errors: [],
  };

  const sessoes = await repo.sessoes();
  if (!sessoes) {
    resumo.errors.push("nao consegui ler channel_sessions");
    return resumo;
  }
  const estados = await repo.estados(new Date(agora.getTime() - JANELA_ESTADO_DIAS * 86_400_000));
  if (!estados) {
    resumo.errors.push("nao consegui ler o estado no event_log");
    return resumo;
  }

  for (const s of sessoes) {
    resumo.sessoes += 1;
    const estado = estados.get(s.id) ?? null;
    const acao = decidir(estado, s.status, agora);
    try {
      if (acao === "nada") continue;

      if (acao === "abrir") {
        const desde = new Date(agora.getTime() - JANELA_PRINCIPAL_DIAS * 86_400_000);
        const principal = await repo.teveMovimento(s, desde);
        if (principal === null) {
          resumo.errors.push(`${s.waha_session_name}: nao consegui ler as mensagens`);
          continue;
        }
        // Sessão sem tráfego recente é abandonada ou nunca usada: não é queda.
        if (!principal) continue;
        const ok = await repo.gravar({
          organization_id: s.organization_id,
          event_type: EVENTO_FORA,
          entity_id: s.id,
          payload: { sessao: s.waha_session_name, status: s.status, fora_desde: agora.toISOString() },
        });
        if (ok) resumo.abertas += 1;
        else resumo.errors.push(`${s.waha_session_name}: nao consegui gravar ${EVENTO_FORA}`);
        continue;
      }

      const foraDesde = estado?.foraDesde ?? estado?.em ?? agora;

      if (acao === "fechar") {
        const ok = await repo.gravar({
          organization_id: s.organization_id,
          event_type: EVENTO_VOLTOU,
          entity_id: s.id,
          payload: {
            sessao: s.waha_session_name,
            fora_desde: foraDesde.toISOString(),
            avisado: false,
          },
        });
        if (!ok) resumo.errors.push(`${s.waha_session_name}: nao consegui gravar ${EVENTO_VOLTOU}`);
        continue;
      }

      if (acao === "alarmar") {
        const canais = await avisar({ tipo: "caiu", sessao: s, foraDesde, agora });
        // Sem canal nenhum, não grava: o próximo tique tenta de novo. Melhor
        // insistir do que dar por avisado um alarme que não saiu.
        if (canais.length === 0) {
          resumo.errors.push(`${s.waha_session_name}: caiu e nenhum canal aceitou o aviso`);
          continue;
        }
        const ok = await repo.gravar({
          organization_id: s.organization_id,
          event_type: EVENTO_ALARMADA,
          entity_id: s.id,
          payload: {
            sessao: s.waha_session_name,
            status: s.status,
            fora_desde: foraDesde.toISOString(),
            canais,
          },
        });
        if (!ok) resumo.errors.push(`${s.waha_session_name}: avisou mas nao gravou ${EVENTO_ALARMADA}`);
        resumo.alarmes += 1;
        resumo.detalhes.push(`${s.waha_session_name}: caiu (${s.status}) via ${canais.join("+")}`);
        continue;
      }

      // avisar_volta
      const canais = await avisar({ tipo: "voltou", sessao: s, foraDesde, agora });
      // Aqui grava mesmo sem canal: insistir em "voltou" não ajuda ninguém e
      // deixaria o estado preso em "alarmada".
      const ok = await repo.gravar({
        organization_id: s.organization_id,
        event_type: EVENTO_VOLTOU,
        entity_id: s.id,
        payload: {
          sessao: s.waha_session_name,
          fora_desde: foraDesde.toISOString(),
          minutos_fora: Math.round((agora.getTime() - foraDesde.getTime()) / 60_000),
          avisado: canais.length > 0,
          canais,
        },
      });
      if (!ok) resumo.errors.push(`${s.waha_session_name}: nao consegui gravar ${EVENTO_VOLTOU}`);
      resumo.voltas += 1;
      resumo.detalhes.push(`${s.waha_session_name}: voltou via ${canais.join("+") || "nenhum canal"}`);
    } catch (err) {
      resumo.errors.push(`${s.waha_session_name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return resumo;
}

// ─────────────────────────────────────────────────────────────────────────────
// Banco
// ─────────────────────────────────────────────────────────────────────────────

export function repoSupabase(admin: SupabaseClient): Repo {
  return {
    async sessoes() {
      const { data, error } = await admin
        .from("channel_sessions")
        .select("id, organization_id, waha_session_name, status, phone_number");
      if (error) return null;
      return (data ?? []) as SessaoLinha[];
    },

    async estados(desde) {
      const { data, error } = await admin
        .from("event_log")
        .select("entity_id, event_type, payload, created_at")
        .eq("entity_kind", "channel_session")
        .in("event_type", EVENTOS as unknown as string[])
        .gte("created_at", desde.toISOString())
        .order("created_at", { ascending: false });
      if (error) return null;
      const mapa = new Map<string, Estado>();
      for (const r of (data ?? []) as {
        entity_id: string | null;
        event_type: string;
        payload: { fora_desde?: string } | null;
        created_at: string;
      }[]) {
        if (!r.entity_id || mapa.has(r.entity_id)) continue; // já tem o mais novo
        const tipo: TipoEstado =
          r.event_type === EVENTO_FORA ? "fora" : r.event_type === EVENTO_ALARMADA ? "alarmada" : "voltou";
        const fd = r.payload?.fora_desde ? new Date(r.payload.fora_desde) : null;
        mapa.set(r.entity_id, {
          tipo,
          em: new Date(r.created_at),
          foraDesde: fd && !Number.isNaN(fd.getTime()) ? fd : null,
        });
      }
      return mapa;
    },

    async teveMovimento(sessao, desde) {
      const { data, error } = await admin
        .from("messages")
        .select("id")
        .eq("organization_id", sessao.organization_id)
        .eq("channel_session_id", sessao.id)
        .gte("sent_at", desde.toISOString())
        .limit(1);
      if (error) return null;
      return (data ?? []).length > 0;
    },

    async gravar(evento) {
      // Insert direto com status 'done': é registro de estado, não trabalho
      // para o event-log-drain. Entrar como 'pending' deixaria a linha
      // parada na fila para sempre.
      const { error } = await admin.from("event_log").insert({
        organization_id: evento.organization_id,
        event_type: evento.event_type,
        entity_kind: "channel_session",
        entity_id: evento.entity_id,
        payload: evento.payload,
        metadata: { source: "alarme-sessao" },
        status: "done",
      });
      if (error) {
        logger.warn("[ops.alarme-sessao] gravar estado falhou", {
          event_type: evento.event_type,
          error: error.message,
        });
        return false;
      }
      return true;
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Canais (nenhum passa pelo WhatsApp)
// ─────────────────────────────────────────────────────────────────────────────

function horaBRT(d: Date): string {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );
}

/** Monta assunto e corpo. Exportado para teste. */
export function montarTexto(aviso: Aviso, nomeTenant: string): { titulo: string; corpo: string } {
  const { sessao, foraDesde, agora } = aviso;
  const numero = sessao.phone_number ? ` (${sessao.phone_number})` : "";
  const minutos = Math.max(0, Math.round((agora.getTime() - foraDesde.getTime()) / 60_000));

  if (aviso.tipo === "caiu") {
    return {
      titulo: `🚨 WhatsApp da ${nomeTenant} caiu`,
      corpo:
        `A sessão ${sessao.waha_session_name}${numero} está em ${sessao.status ?? "estado desconhecido"} ` +
        `desde ${horaBRT(foraDesde)} (há ${minutos} min).\n\n` +
        `Enquanto ela estiver fora, o robô não responde os leads e os avisos aos corretores ` +
        `não saem, porque saem por este mesmo número.\n\n` +
        `Em 30/11 e 14/12/2026 a causa foi o WhatsApp exigir versão nova do WAHA (erro 405): ` +
        `a cura foi atualizar a imagem do WAHA na VPS e reconectar a sessão.`,
    };
  }
  return {
    titulo: `✅ WhatsApp da ${nomeTenant} voltou`,
    corpo:
      `A sessão ${sessao.waha_session_name}${numero} voltou a WORKING às ${horaBRT(agora)}, ` +
      `depois de ${minutos} min fora (desde ${horaBRT(foraDesde)}).\n\n` +
      `Vale conferir se há lead que escreveu nesse intervalo e ficou sem resposta.`,
  };
}

/**
 * Avisa os admins do tenant por push e e-mail, e registra no Sentry.
 *
 * Mesmo destinatário do alarme de runs (só admin, ver alarme-runs.ts): quem
 * conserta a VPS é o gestor, não o corretor.
 *
 * Situação em 14/12/2026: o RESEND_API_KEY não está na Vercel e o admin não tem
 * aparelho com push assinado. O Sentry é o canal que já existe; e-mail e push
 * passam a valer assim que forem configurados, sem mudar código.
 */
export function avisarForaDoWhatsApp(admin: SupabaseClient): Avisar {
  return async (aviso) => {
    const orgId = aviso.sessao.organization_id;
    const canais: string[] = [];

    const { data: org } = await admin
      .from("organizations")
      .select("display_name, legal_name, slug")
      .eq("id", orgId)
      .maybeSingle();
    const o = org as { display_name: string | null; legal_name: string | null; slug: string | null } | null;
    const nome = o?.display_name || o?.legal_name || o?.slug || orgId.slice(0, 8);
    const { titulo, corpo } = montarTexto(aviso, nome);

    const { data: membros } = await admin
      .from("user_organizations")
      .select("user_id")
      .eq("organization_id", orgId)
      .is("revoked_at", null)
      .eq("role", "admin");
    const userIds = [...new Set(((membros ?? []) as { user_id: string }[]).map((m) => m.user_id))];

    // 1) Push no PWA.
    let pushes = 0;
    for (const uid of userIds) {
      try {
        pushes += await sendPushToUser(admin, orgId, uid, {
          title: titulo,
          body: corpo.split("\n\n")[0] ?? corpo,
          url: "/app/connections",
          tag: `sessao-${aviso.sessao.id}`,
        });
      } catch (err) {
        logger.warn("[ops.alarme-sessao] push falhou", {
          organization_id: orgId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    if (pushes > 0) canais.push("push");

    // 2) E-mail.
    const emails: string[] = [];
    for (const uid of userIds) {
      try {
        const { data } = await admin.auth.admin.getUserById(uid);
        const email = data?.user?.email;
        if (email) emails.push(email);
      } catch {
        // sem e-mail desse admin; segue com os outros
      }
    }
    if (emails.length > 0) {
      const res = await sendEmail({
        to: [...new Set(emails)],
        subject: titulo,
        text: corpo,
        html: corpo
          .split("\n\n")
          .map((p) => `<p>${escapeHtml(p)}</p>`)
          .join(""),
        tags: [{ name: "kind", value: "alarme_sessao" }],
      });
      if (res.ok) canais.push("email");
      else if (res.error !== "not_configured") {
        logger.warn("[ops.alarme-sessao] e-mail falhou", {
          organization_id: orgId,
          error: res.error,
          details: res.details,
        });
      }
    }

    // 3) Sentry. Fingerprint por queda: cada queda vira um issue NOVO, e issue
    //    novo é o que dispara o e-mail de alerta padrão do Sentry.
    if (Sentry.getClient()) {
      Sentry.captureMessage(titulo, {
        level: aviso.tipo === "caiu" ? "error" : "info",
        fingerprint: [
          "whatsapp-sessao",
          aviso.tipo,
          aviso.sessao.id,
          aviso.foraDesde.toISOString(),
        ],
        tags: {
          organization_id: orgId,
          waha_session: aviso.sessao.waha_session_name,
          alarme: `sessao_${aviso.tipo}`,
        },
        extra: { status: aviso.sessao.status, fora_desde: aviso.foraDesde.toISOString() },
      });
      canais.push("sentry");
    }

    return canais;
  };
}

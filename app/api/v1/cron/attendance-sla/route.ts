/**
 * GET/POST /api/v1/cron/attendance-sla — varredura de SLA de atendimento (C4).
 *
 * Roda a cada minuto (tick real via crontab da VPS; fallback diário na Vercel
 * Hobby). Só age em tenants com attendance_settings.enabled=true.
 *
 * Auth: `Authorization: Bearer <INTERNAL_CRON_SECRET|INTERNAL_SECRET>` ou
 * header `X-Cron-Secret` (mesmo contrato do agent-dispatcher/event-log-drain).
 */
import { randomUUID } from "node:crypto";
import type { NextRequest } from "next/server";

import { ok, fail } from "@/lib/api/wrappers";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { createAdminClient } from "@/lib/supabase/admin";
import { sweepAttendanceSla } from "@/lib/attendance/sla";
import { liberarAvisosAdiados, repoAvisosSupabase } from "@/lib/attendance/aviso-noturno";
import { notifyAssigneeNewLead } from "@/lib/attendance/notify";
import { varrerAlarmes } from "@/lib/ops/alarme-runs";
import { avisarForaDoWhatsApp, repoSupabase, varrerSessoes } from "@/lib/ops/alarme-sessao";

export const dynamic = "force-dynamic";

async function handle(req: NextRequest): Promise<Response> {
  const requestId = randomUUID();

  const auth = req.headers.get("authorization") ?? "";
  const bearer = auth.startsWith("Bearer ") ? auth.slice("Bearer ".length).trim() : "";
  const headerSecret = req.headers.get("x-cron-secret")?.trim() ?? "";
  const provided = bearer || headerSecret;

  const accepted: string[] = [];
  if (env.INTERNAL_CRON_SECRET) accepted.push(env.INTERNAL_CRON_SECRET);
  if (env.INTERNAL_SECRET) accepted.push(env.INTERNAL_SECRET);
  if (accepted.length === 0 || !provided || !accepted.includes(provided)) {
    return fail("forbidden", "Cron secret missing or invalid.", 403, { requestId });
  }

  // 📵 O ALARME DE WHATSAPP CAÍDO TAMBÉM PEGA CARONA, pelo mesmo motivo: é o
  // tick de minuto que já existe. Em 30/11 e 14/12/2026 a sessão do WAHA caiu
  // (erro 405) e ninguém soube por horas. O aviso sai por push/e-mail/Sentry,
  // nunca pelo WhatsApp, que é justamente o que caiu. Custa duas leituras
  // pequenas por passada e só grava quando o estado da sessão muda. Ver
  // lib/ops/alarme-sessao.ts. Roda ANTES da distribuição: se a varredura de
  // atendimento quebrar e devolver 500, o alarme de queda não pode ir junto.
  // E falha aqui não derruba a distribuição.
  try {
    const adminSessao = createAdminClient();
    const sessao = await varrerSessoes(repoSupabase(adminSessao), avisarForaDoWhatsApp(adminSessao));
    if (sessao.alarmes > 0 || sessao.voltas > 0 || sessao.errors.length > 0) {
      logger.warn("[attendance-sla.cron] alarme de sessao", { ...sessao, requestId });
    }
  } catch (err) {
    logger.error("[attendance-sla.cron] varredura de sessao falhou (ignorada)", {
      error: err instanceof Error ? err.message : String(err),
      requestId,
    });
  }

  // 🌙 AVISOS DE MADRUGADA: o handoff da IA entre 22h e 8h guarda o aviso do
  // corretor em vez de acordá-lo (Gilvam, 02h42 de 15/12/2026). Fora desse
  // horário, cada tick manda até 10 guardados. Ver lib/attendance/aviso-noturno.ts.
  // Antes da distribuição, pelo mesmo motivo do alarme: um 500 lá não pode
  // segurar os avisos aqui. Falha aqui não derruba nada.
  try {
    const adminAviso = createAdminClient();
    const avisos = await liberarAvisosAdiados(repoAvisosSupabase(adminAviso), (aviso, observacao) =>
      notifyAssigneeNewLead(adminAviso, {
        organizationId: aviso.organizationId,
        conversationId: aviso.conversationId,
        assigneeUserId: aviso.assigneeUserId,
        kind: aviso.kind,
        observacao,
      }),
    );
    if (avisos.liberados > 0 || avisos.descartados > 0 || avisos.falhas > 0) {
      logger.info("[attendance-sla.cron] avisos de madrugada liberados", { ...avisos, requestId });
    }
  } catch (err) {
    logger.error("[attendance-sla.cron] liberacao de avisos falhou (ignorada)", {
      error: err instanceof Error ? err.message : String(err),
      requestId,
    });
  }

  let summary;
  try {
    summary = await sweepAttendanceSla(createAdminClient());
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    logger.error("[attendance-sla.cron] sweep threw", { error: detail, requestId });
    return fail("internal_error", detail, 500, { requestId });
  }

  if (summary.reassigned || summary.escalated_to_manager || summary.first_response_alerts) {
    logger.info("[attendance-sla.cron] tick", { ...summary, requestId });
  }

  // ⏰ O ALARME DE BOT QUEBRADO PEGA CARONA AQUI, e o motivo é prático.
  //
  // Ele tem rota própria (/api/v1/cron/alarme-runs), mas o plano Hobby da
  // Vercel só permite cron DIÁRIO, agendado às 00h50 BRT — e o alarme olha a
  // ÚLTIMA HORA. Na madrugada não há amostra, então o critério de volume mínimo
  // nunca fecharia: seria um alarme que não dispara nunca, não um alarme lento.
  //
  // O Darlei não quis outro tick no crontab da VPS (09/09/2026), então o alarme
  // vem de carona neste, que já bate a cada minuto. Custa duas consultas por
  // passada e o próprio alarme tem silêncio de 3h entre avisos iguais, então
  // não vira ruído nem carga.
  //
  // Falha aqui NÃO derruba a distribuição: a varredura de atendimento é o
  // trabalho principal desta rota, e o alarme é acessório.
  try {
    const alarme = await varrerAlarmes(createAdminClient());
    if (alarme.alarmes > 0 || alarme.errors.length > 0) {
      logger.warn("[attendance-sla.cron] alarme de bot", { ...alarme, requestId });
    }
  } catch (err) {
    logger.error("[attendance-sla.cron] varredura de alarme falhou (ignorada)", {
      error: err instanceof Error ? err.message : String(err),
      requestId,
    });
  }

  return ok(summary, { requestId, meta: { requestId } });
}

export async function GET(req: NextRequest): Promise<Response> {
  return handle(req);
}

export async function POST(req: NextRequest): Promise<Response> {
  return handle(req);
}

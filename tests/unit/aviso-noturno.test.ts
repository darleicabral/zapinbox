/**
 * @vitest-environment node
 *
 * 15/12/2026: o Gilvam recebeu um lead às 02h42 e acordou. Aviso do handoff de
 * madrugada (22h às 8h de Brasília) espera, e o cron manda de manhã.
 *
 * Datas SEMPRE com "Z": Brasília é UTC-3 o ano todo, então 02:42 BRT = 05:42Z.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: "https://exemplo.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "teste",
    NEXT_PUBLIC_APP_URL: "http://localhost:3000",
    INTERNAL_SECRET: "teste",
  },
}));

import {
  EVENTO_AVISO_ADIADO,
  MAX_TENTATIVAS,
  TETO_POR_TICK,
  ehMadrugada,
  liberarAvisosAdiados,
  observacaoDoAvisoAdiado,
  type AvisoAdiado,
  type RepoAvisos,
} from "@/lib/attendance/aviso-noturno";
import { notifyAssigneeNewLead } from "@/lib/attendance/notify";

const MADRUGADA = new Date("2026-12-15T05:42:00Z"); // 02:42 BRT
const MANHA = new Date("2026-12-15T11:00:00Z"); // 08:00 BRT

describe("ehMadrugada (Brasília)", () => {
  it.each([
    ["2026-12-15T00:59:00Z", false], // 21:59
    ["2026-12-15T01:00:00Z", true], // 22:00
    ["2026-12-15T03:00:00Z", true], // 00:00
    ["2026-12-15T05:42:00Z", true], // 02:42, o caso do Gilvam
    ["2026-12-15T10:59:00Z", true], // 07:59
    ["2026-12-15T11:00:00Z", false], // 08:00
    ["2026-12-15T17:00:00Z", false], // 14:00
  ])("%s -> %s", (iso, esperado) => {
    expect(ehMadrugada(new Date(iso))).toBe(esperado);
  });
});

describe("observacaoDoAvisoAdiado", () => {
  it("diz a que horas o lead foi encaminhado", () => {
    expect(observacaoDoAvisoAdiado(MADRUGADA, null)).toBe(
      "Encaminhado às 02:42, de madrugada. O aviso esperou até agora.",
    );
  });
  it("mantém o recado original embaixo", () => {
    expect(observacaoDoAvisoAdiado(MADRUGADA, "Lead pediu pra ligar depois das 14h")).toBe(
      "Encaminhado às 02:42, de madrugada. O aviso esperou até agora.\nLead pediu pra ligar depois das 14h",
    );
  });
});

function aviso(over: Partial<AvisoAdiado> = {}): AvisoAdiado {
  return {
    id: "ev1",
    organizationId: "org",
    conversationId: "conv1",
    assigneeUserId: "gilvam",
    kind: "assigned",
    observacao: null,
    encaminhadoEm: MADRUGADA,
    tentativas: 0,
    ...over,
  };
}

function repoFake(fila: AvisoAdiado[], dono: string | null = "gilvam") {
  const concluidos: { id: string; status: string; detalhe: string; tentativas: number }[] = [];
  const pedidos: number[] = [];
  const repo: RepoAvisos = {
    async pendentes(limite) {
      pedidos.push(limite);
      return fila.slice(0, limite);
    },
    async reservar() {
      return true;
    },
    async donoAtual() {
      return dono;
    },
    async concluir(id, status, detalhe, tentativas) {
      concluidos.push({ id, status, detalhe, tentativas });
    },
  };
  return { repo, concluidos, pedidos };
}

describe("liberarAvisosAdiados", () => {
  it("de madrugada não manda nada nem lê a fila", async () => {
    const { repo, pedidos } = repoFake([aviso()]);
    const enviar = vi.fn(async () => true);
    const r = await liberarAvisosAdiados(repo, enviar, MADRUGADA);
    expect(r.segurando).toBe(true);
    expect(enviar).not.toHaveBeenCalled();
    expect(pedidos).toEqual([]);
  });

  it("às 08:00 manda o aviso guardado com a hora do encaminhamento", async () => {
    const { repo, concluidos } = repoFake([aviso()]);
    const enviar = vi.fn(async () => true);
    const r = await liberarAvisosAdiados(repo, enviar, MANHA);
    expect(r.liberados).toBe(1);
    expect(enviar).toHaveBeenCalledWith(
      expect.objectContaining({ assigneeUserId: "gilvam" }),
      "Encaminhado às 02:42, de madrugada. O aviso esperou até agora.",
    );
    expect(concluidos).toEqual([{ id: "ev1", status: "done", detalhe: "enviado", tentativas: 1 }]);
  });

  it("conversa que mudou de dono à noite não avisa o corretor antigo", async () => {
    const { repo, concluidos } = repoFake([aviso()], "robson");
    const enviar = vi.fn(async () => true);
    const r = await liberarAvisosAdiados(repo, enviar, MANHA);
    expect(enviar).not.toHaveBeenCalled();
    expect(r.descartados).toBe(1);
    expect(concluidos[0]).toMatchObject({ status: "done", detalhe: "dono_mudou" });
  });

  it("falha volta pra fila e desiste na última tentativa", async () => {
    const enviar = vi.fn(async () => false);
    const a = repoFake([aviso()]);
    await liberarAvisosAdiados(a.repo, enviar, MANHA);
    expect(a.concluidos[0]).toMatchObject({ status: "pending", tentativas: 1 });

    const b = repoFake([aviso({ tentativas: MAX_TENTATIVAS - 1 })]);
    await liberarAvisosAdiados(b.repo, enviar, MANHA);
    expect(b.concluidos[0]).toMatchObject({ status: "dead", tentativas: MAX_TENTATIVAS });
  });

  it("não escoa mais que o teto por tick", async () => {
    const fila = Array.from({ length: 25 }, (_, i) => aviso({ id: `ev${i}` }));
    const { repo } = repoFake(fila);
    const enviar = vi.fn(async () => true);
    const r = await liberarAvisosAdiados(repo, enviar, MANHA);
    expect(r.liberados).toBe(TETO_POR_TICK);
  });
});

/** Cliente Supabase de mentira: registra insert no event_log e responde vazio ao resto. */
function adminFake() {
  const inserts: { table: string; row: Record<string, unknown> }[] = [];
  const vazio: unknown = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "then") return (res: (v: unknown) => void) => res({ data: null, error: null });
        return () => vazio;
      },
    },
  );
  const admin = {
    from(table: string) {
      return {
        insert(row: Record<string, unknown>) {
          inserts.push({ table, row });
          return Promise.resolve({ error: null });
        },
        select: () => vazio,
        update: () => vazio,
      };
    },
    rpc: () => vazio,
  };
  return { admin: admin as never, inserts };
}

describe("notifyAssigneeNewLead com segurarNaMadrugada", () => {
  const base = {
    organizationId: "org",
    conversationId: "conv1",
    assigneeUserId: "gilvam",
    kind: "assigned" as const,
  };

  it("de madrugada guarda o aviso e não envia", async () => {
    const { admin, inserts } = adminFake();
    const r = await notifyAssigneeNewLead(admin, { ...base, segurarNaMadrugada: true, agora: MADRUGADA });
    expect(r).toBe(true);
    expect(inserts).toHaveLength(1);
    expect(inserts[0]?.table).toBe("event_log");
    expect(inserts[0]?.row).toMatchObject({
      event_type: EVENTO_AVISO_ADIADO,
      status: "pending",
      payload: expect.objectContaining({ assignee_user_id: "gilvam", encaminhado_em: MADRUGADA.toISOString() }),
    });
  });

  it("de dia não guarda nada", async () => {
    const { admin, inserts } = adminFake();
    await notifyAssigneeNewLead(admin, { ...base, segurarNaMadrugada: true, agora: MANHA });
    expect(inserts).toHaveLength(0);
  });

  it("sem a trava (SLA, resgate, tela) avisa mesmo de madrugada", async () => {
    const { admin, inserts } = adminFake();
    await notifyAssigneeNewLead(admin, { ...base, agora: MADRUGADA });
    expect(inserts).toHaveLength(0);
  });
});

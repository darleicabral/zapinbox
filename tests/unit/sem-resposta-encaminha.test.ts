/**
 * @vitest-environment node
 *
 * Pedido do Darlei (14/12/2026): lead que não responde a IA em 15 min vai pro
 * corretor, com o aviso "Cliente não interagiu via mensagem. Favor LIGAR".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  jaAtendia: null as string | null,
  proximo: "u-rodizio" as string | null,
  avisos: [] as { assigneeUserId: string; kind: string }[],
}));

// notify.ts valida variaveis de ambiente ao carregar; aqui so as funcoes puras importam.
vi.mock("@/lib/env", () => ({ env: {} }));
vi.mock("@/lib/push/send", () => ({ sendPushToUser: async () => 0 }));
vi.mock("@/lib/waha/send", () => ({ resolveChatIdChecked: async () => null, sendWAHA: async () => null }));
vi.mock("@/lib/attendance/quem-atendia", () => ({
  corretorQueJaAtendeu: async () => h.jaAtendia,
}));
vi.mock("@/lib/attendance/rotation", () => ({
  pickNextAssignee: async () => h.proximo,
}));
vi.mock("@/lib/attendance/notify", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  notifyAssigneeNewLead: async (_a: unknown, args: { assigneeUserId: string; kind: string }) => {
    h.avisos.push({ assigneeUserId: args.assigneeUserId, kind: args.kind });
    return true;
  },
}));

import { cabecalhoDoAviso, telefoneLegivel } from "@/lib/attendance/notify";
import {
  decidirSemResposta,
  deveEncaminharSemResposta,
  encaminharSemResposta,
  ENCAMINHAR_SEM_RESPOSTA_MIN,
} from "@/lib/attendance/sem-resposta";

describe("quando encaminhar", () => {
  it("antes dos 15 min ainda é a vez do lead", () => {
    expect(deveEncaminharSemResposta({ minDesdeRespostaDaIa: 14.9, minutosDesdeAberturaMin: 300 })).toBe(false);
  });

  it("aos 15 min vai pro corretor", () => {
    expect(ENCAMINHAR_SEM_RESPOSTA_MIN).toBe(15);
    expect(deveEncaminharSemResposta({ minDesdeRespostaDaIa: 15, minutosDesdeAberturaMin: 300 })).toBe(true);
    expect(deveEncaminharSemResposta({ minDesdeRespostaDaIa: 16, minutosDesdeAberturaMin: 300 })).toBe(true);
  });

  it("calado há 5 horas no meio do expediente é acervo, não encaminha", () => {
    expect(deveEncaminharSemResposta({ minDesdeRespostaDaIa: 300, minutosDesdeAberturaMin: 360 })).toBe(false);
  });

  it("conversa parada há semanas NÃO passa às 9h, quando a idade efetiva zera", () => {
    // o caso medido antes do deploy: 186 conversas assim seriam encaminhadas
    expect(deveEncaminharSemResposta({ minDesdeRespostaDaIa: 20 * 24 * 60, minutosDesdeAberturaMin: 0 })).toBe(false);
  });

  it("lead da sexta 18h é encaminhado na segunda 9h (63h depois)", () => {
    expect(deveEncaminharSemResposta({ minDesdeRespostaDaIa: 63 * 60, minutosDesdeAberturaMin: 0 })).toBe(true);
  });

  it("quem sumiu de madrugada é encaminhado na abertura do expediente", () => {
    // IA respondeu às 23h, são 9h01: 10 horas de silêncio, 1 min de expediente
    expect(deveEncaminharSemResposta({ minDesdeRespostaDaIa: 601, minutosDesdeAberturaMin: 1 })).toBe(true);
  });
});

describe("a ordem dentro da varredura do follow-up", () => {
  const base = { encaminharLigado: true, minutosDesdeAberturaMin: 300, encaminhadosNestaPassada: 0 };

  it("com 14 min o lead NÃO leva o toque de 15 min: espera o encaminhamento", () => {
    // o toque conta da fala do lead (já 15 min), o encaminhamento da IA (14 min)
    expect(decidirSemResposta({ ...base, minDesdeRespostaDaIa: 14 })).toBe("esperar");
  });

  it("aos 15 min encaminha em vez de mandar o toque", () => {
    expect(decidirSemResposta({ ...base, minDesdeRespostaDaIa: 15 })).toBe("encaminhar");
  });

  it("rodízio desligado: tudo como era, só cadência", () => {
    expect(decidirSemResposta({ ...base, encaminharLigado: false, minDesdeRespostaDaIa: 20 })).toBe("cadencia");
    expect(decidirSemResposta({ ...base, encaminharLigado: false, minDesdeRespostaDaIa: 5 })).toBe("cadencia");
  });

  it("acervo não acorda corretor", () => {
    expect(decidirSemResposta({ ...base, minDesdeRespostaDaIa: 300, minutosDesdeAberturaMin: 360 })).toBe("cadencia");
  });

  it("teto cheio espera o próximo tique, sem toque no lugar", () => {
    expect(decidirSemResposta({ ...base, minDesdeRespostaDaIa: 20, encaminhadosNestaPassada: 10 })).toBe("esperar");
  });
});

describe("o aviso ao corretor", () => {
  it("traz o texto pedido, palavra por palavra", () => {
    expect(cabecalhoDoAviso("sem_resposta")).toContain("Cliente não interagiu via mensagem. Favor LIGAR");
  });

  it("não muda o aviso dos outros encaminhamentos", () => {
    expect(cabecalhoDoAviso("assigned")).toBe("🔔 Novo lead pra você");
    expect(cabecalhoDoAviso("sla_alert")).toBe("🚨 Cliente esperando resposta");
  });

  it("mostra o telefone pronto pra ligar", () => {
    expect(telefoneLegivel("+5531999998888")).toBe("(31) 99999-8888");
    expect(telefoneLegivel("+553133334444")).toBe("(31) 3333-4444");
  });
});

/** Banco falso: só o update com CAS em assigned_to_user_id importa aqui. */
function bancoFalso(donoAtual: string | null) {
  const estado = { dono: donoAtual, eventos: 0 };
  const admin = {
    rpc: async () => {
      estado.eventos += 1;
      return { error: null };
    },
    from: () => {
      let patch: { assigned_to_user_id?: string } = {};
      let exigeSemDono = false;
      const q = {
        update(p: typeof patch) {
          patch = p;
          return q;
        },
        eq: () => q,
        is(col: string, v: unknown) {
          if (col === "assigned_to_user_id" && v === null) exigeSemDono = true;
          return q;
        },
        select: () => q,
        async maybeSingle() {
          if (exigeSemDono && estado.dono !== null) return { data: null, error: null };
          estado.dono = patch.assigned_to_user_id ?? estado.dono;
          return { data: { id: "c1" }, error: null };
        },
      };
      return q;
    },
  };
  return { admin: admin as never, estado };
}

const ARGS = { organizationId: "o1", conversationId: "c1", now: new Date(), minSemResposta: 16 };

describe("encaminharSemResposta", () => {
  beforeEach(() => {
    h.jaAtendia = null;
    h.proximo = "u-rodizio";
    h.avisos = [];
  });

  it("atribui pelo rodízio e manda o aviso de LIGAR", async () => {
    const { admin, estado } = bancoFalso(null);
    expect(await encaminharSemResposta(admin, ARGS)).toBe("u-rodizio");
    expect(estado.dono).toBe("u-rodizio");
    expect(h.avisos).toEqual([{ assigneeUserId: "u-rodizio", kind: "sem_resposta" }]);
  });

  it("devolve pra quem já falava com o lead, sem passar pelo rodízio", async () => {
    h.jaAtendia = "u-robson";
    const { admin, estado } = bancoFalso(null);
    expect(await encaminharSemResposta(admin, ARGS)).toBe("u-robson");
    expect(estado.dono).toBe("u-robson");
  });

  it("conversa que ganhou dono no mesmo segundo não é tomada nem avisada", async () => {
    const { admin, estado } = bancoFalso("u-outro");
    expect(await encaminharSemResposta(admin, ARGS)).toBeNull();
    expect(estado.dono).toBe("u-outro");
    expect(h.avisos).toEqual([]);
  });

  it("sem corretor elegível não atribui nada (a cadência segue como rede)", async () => {
    h.proximo = null;
    const { admin, estado } = bancoFalso(null);
    expect(await encaminharSemResposta(admin, ARGS)).toBeNull();
    expect(estado.dono).toBeNull();
    expect(h.avisos).toEqual([]);
  });
});

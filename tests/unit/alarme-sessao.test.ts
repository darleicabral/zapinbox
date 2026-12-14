/**
 * @vitest-environment node
 *
 * 📵 O alarme de WhatsApp caído.
 *
 * Em 30/11 e 14/12/2026 a sessão WAHA de Avant e Itaville caiu com erro 405 (o
 * WhatsApp exigiu versão nova do WAHA). Em 14/12 caiu às 01h09 e só foi
 * descoberto às 06h55, por acaso: o robô ficou mudo e os avisos aos corretores,
 * que saem pelo mesmo número, pararam junto.
 *
 * O que estes testes prendem:
 *  - avisa UMA vez por queda, depois de 10 min, e avisa de novo quando volta;
 *  - restart curto do WAHA não vira alarme;
 *  - sessão abandonada ou nunca usada não vira alarme;
 *  - o relógio não zera com sessão oscilando FAILED/STARTING;
 *  - leitura que falha não vira decisão;
 *  - o tique de minuto só grava quando o estado muda;
 *  - o aviso nunca sai pelo WhatsApp.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: "https://exemplo.supabase.co",
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "teste",
    SUPABASE_SERVICE_ROLE_KEY: "teste",
    NEXT_PUBLIC_APP_URL: "http://localhost:3000",
    INTERNAL_SECRET: "teste",
  },
}));

const sendEmail = vi.fn();
vi.mock("@/lib/email/resend", () => ({ sendEmail: (...a: unknown[]) => sendEmail(...a) }));
const sendPushToUser = vi.fn();
vi.mock("@/lib/push/send", () => ({ sendPushToUser: (...a: unknown[]) => sendPushToUser(...a) }));
const captureMessage = vi.fn();
let sentryLigado = true;
vi.mock("@sentry/nextjs", () => ({
  captureMessage: (...a: unknown[]) => captureMessage(...a),
  getClient: () => (sentryLigado ? {} : undefined),
}));

import {
  avisarForaDoWhatsApp,
  decidir,
  EVENTO_ALARMADA,
  EVENTO_FORA,
  EVENTO_VOLTOU,
  montarTexto,
  TOLERANCIA_MIN,
  varrerSessoes,
  type Avisar,
  type Aviso,
  type Estado,
  type EventoNovo,
  type Repo,
  type SessaoLinha,
} from "@/lib/ops/alarme-sessao";

// ─── um banco de mentira, com o event_log em memória ─────────────────────────

const ITAVILLE = "4b5162b2-dc74-426f-af25-d181f605aa5d";
const AVANT = "bd014ed4-f62f-42f3-b092-3182cef3ef0b";

function sessao(id: string, org: string, nome: string, status: string): SessaoLinha {
  return { id, organization_id: org, waha_session_name: nome, status, phone_number: null };
}

class RepoFake implements Repo {
  sessoesAtuais: SessaoLinha[] = [];
  /** ids de sessão que trafegaram mensagem nos últimos dias */
  comMovimento = new Set<string>();
  eventos: (EventoNovo & { em: Date })[] = [];
  gravacoes = 0;
  relogio = new Date();
  falharSessoes = false;
  falharEstados = false;
  falharMovimento = false;

  async sessoes() {
    return this.falharSessoes ? null : this.sessoesAtuais.map((s) => ({ ...s }));
  }
  async estados(desde: Date) {
    if (this.falharEstados) return null;
    const mapa = new Map<string, Estado>();
    for (const e of [...this.eventos].reverse()) {
      if (e.em < desde || mapa.has(e.entity_id)) continue;
      const fd = typeof e.payload.fora_desde === "string" ? new Date(e.payload.fora_desde) : null;
      mapa.set(e.entity_id, {
        tipo: e.event_type === EVENTO_FORA ? "fora" : e.event_type === EVENTO_ALARMADA ? "alarmada" : "voltou",
        em: e.em,
        foraDesde: fd,
      });
    }
    return mapa;
  }
  async teveMovimento(s: SessaoLinha) {
    return this.falharMovimento ? null : this.comMovimento.has(s.id);
  }
  async gravar(evento: EventoNovo) {
    this.gravacoes += 1;
    this.eventos.push({ ...evento, em: new Date(this.relogio) });
    return true;
  }
  status(id: string, status: string) {
    const s = this.sessoesAtuais.find((x) => x.id === id);
    if (!s) throw new Error(id);
    s.status = status;
  }
}

/** Um avisador que registra tudo e responde com os canais pedidos. */
function avisador(canais: string[] = ["email"]) {
  const chamadas: Aviso[] = [];
  const fn: Avisar = async (a) => {
    chamadas.push(a);
    return canais;
  };
  return { fn, chamadas };
}

/** Roda um tique por minuto, de `de` até `ate` (inclusive), no horário dado. */
async function tiques(repo: RepoFake, avisar: Avisar, de: Date, minutos: number) {
  const resumos = [];
  for (let i = 0; i < minutos; i++) {
    const agora = new Date(de.getTime() + i * 60_000);
    repo.relogio = agora;
    resumos.push(await varrerSessoes(repo, avisar, { now: agora }));
  }
  return resumos;
}

/** O cenário de produção de 14/12: as duas principais e as abandonadas. */
function producao(): RepoFake {
  const r = new RepoFake();
  r.sessoesAtuais = [
    sessao("s-itaville-velha", ITAVILLE, "org_4b5162b2", "FAILED"),
    sessao("s-itaville", ITAVILLE, "org_4b5162b2_1feedd", "WORKING"),
    sessao("s-avant", AVANT, "org_bd014ed4_e6c7b2", "WORKING"),
    sessao("s-avant-velha", AVANT, "org_bd014ed4_eded0f", "FAILED"),
    sessao("s-teste", "df5652fa-02c8-49c0-b19e-846a8f2a4165", "org_df5652fa", "FAILED"),
    sessao("s-teste-2", "df5652fa-02c8-49c0-b19e-846a8f2a4165", "org_df5652fa_8346f9", "STOPPED"),
  ];
  r.comMovimento = new Set(["s-itaville", "s-avant"]);
  return r;
}

// 14/12/2026 01h09 BRT = 04h09 UTC
const QUEDA = new Date("2026-12-14T04:09:00Z");

beforeEach(() => {
  sendEmail.mockReset();
  sendPushToUser.mockReset();
  captureMessage.mockReset();
  sentryLigado = true;
});

// ─── a decisão pura ─────────────────────────────────────────────────────────

describe("decidir", () => {
  const agora = new Date("2026-12-14T10:00:00Z");
  const ha = (min: number) => new Date(agora.getTime() - min * 60_000);

  it("WORKING sem histórico não faz nada", () => {
    expect(decidir(null, "WORKING", agora)).toBe("nada");
    expect(decidir({ tipo: "voltou", em: ha(60), foraDesde: ha(90) }, "WORKING", agora)).toBe("nada");
  });

  it("fora de WORKING sem estado aberto abre o relógio, qualquer que seja o status", () => {
    for (const st of ["FAILED", "STOPPED", "SCAN_QR_CODE", "STARTING", null]) {
      expect(decidir(null, st, agora), String(st)).toBe("abrir");
    }
    expect(decidir({ tipo: "voltou", em: ha(5), foraDesde: ha(30) }, "FAILED", agora)).toBe("abrir");
  });

  it("dentro da tolerância espera; passou dela, alarma", () => {
    expect(decidir({ tipo: "fora", em: ha(TOLERANCIA_MIN - 1), foraDesde: null }, "FAILED", agora)).toBe("nada");
    expect(decidir({ tipo: "fora", em: ha(TOLERANCIA_MIN), foraDesde: null }, "FAILED", agora)).toBe("alarmar");
  });

  it("já alarmada e ainda fora: fica quieto", () => {
    expect(decidir({ tipo: "alarmada", em: ha(1), foraDesde: ha(20) }, "FAILED", agora)).toBe("nada");
  });

  it("voltou: avisa se tinha alarmado, fecha calado se não", () => {
    expect(decidir({ tipo: "alarmada", em: ha(1), foraDesde: ha(20) }, "WORKING", agora)).toBe("avisar_volta");
    expect(decidir({ tipo: "fora", em: ha(3), foraDesde: ha(3) }, "WORKING", agora)).toBe("fechar");
  });
});

// ─── a madrugada de 14/12, de novo ──────────────────────────────────────────

describe("a queda de 14/12, 01h09, reencenada", () => {
  it("avisa uma vez por volta de 01h19 e de novo quando volta, e mais nada", async () => {
    const repo = producao();
    const av = avisador();

    // 01h00 a 01h08: tudo normal.
    await tiques(repo, av.fn, new Date(QUEDA.getTime() - 9 * 60_000), 9);
    expect(av.chamadas).toHaveLength(0);

    // 01h09: a Itaville e a Avant caem com o 405.
    repo.status("s-itaville", "FAILED");
    repo.status("s-avant", "FAILED");
    // de 01h09 até 06h54: cinco horas e tanto de tique de minuto.
    await tiques(repo, av.fn, QUEDA, 346);

    const caiu = av.chamadas.filter((c) => c.tipo === "caiu");
    expect(caiu.map((c) => c.sessao.waha_session_name).sort()).toEqual([
      "org_4b5162b2_1feedd",
      "org_bd014ed4_e6c7b2",
    ]);
    // Às 01h19, não às 06h55.
    for (const c of caiu) {
      expect(c.agora.toISOString()).toBe("2026-12-14T04:19:00.000Z");
      expect(c.foraDesde.toISOString()).toBe(QUEDA.toISOString());
    }

    // 06h55: a imagem do WAHA é atualizada e as sessões voltam.
    repo.status("s-itaville", "WORKING");
    repo.status("s-avant", "WORKING");
    await tiques(repo, av.fn, new Date("2026-12-14T09:55:00Z"), 60);

    const voltou = av.chamadas.filter((c) => c.tipo === "voltou");
    expect(voltou).toHaveLength(2);
    expect(av.chamadas).toHaveLength(4);
  });

  it("o tique de minuto só grava na mudança: 3 linhas por sessão por queda", async () => {
    const repo = producao();
    const av = avisador();
    repo.status("s-itaville", "FAILED");
    await tiques(repo, av.fn, QUEDA, 300);
    repo.status("s-itaville", "WORKING");
    await tiques(repo, av.fn, new Date(QUEDA.getTime() + 300 * 60_000), 300);

    expect(repo.eventos.map((e) => e.event_type)).toEqual([EVENTO_FORA, EVENTO_ALARMADA, EVENTO_VOLTOU]);
    expect(repo.gravacoes).toBe(3);
  });

  it("uma segunda queda depois da volta alarma de novo", async () => {
    const repo = producao();
    const av = avisador();
    repo.status("s-avant", "FAILED");
    await tiques(repo, av.fn, QUEDA, 15);
    repo.status("s-avant", "WORKING");
    await tiques(repo, av.fn, new Date(QUEDA.getTime() + 15 * 60_000), 5);
    repo.status("s-avant", "FAILED");
    await tiques(repo, av.fn, new Date(QUEDA.getTime() + 20 * 60_000), 15);

    expect(av.chamadas.map((c) => c.tipo)).toEqual(["caiu", "voltou", "caiu"]);
  });
});

// ─── o que NÃO pode virar alarme ───────────────────────────────────────────

describe("o que não é queda", () => {
  it("restart do WAHA (STARTING por 2 min) não avisa ninguém e fecha calado", async () => {
    const repo = producao();
    const av = avisador();
    repo.status("s-itaville", "STARTING");
    await tiques(repo, av.fn, QUEDA, 2);
    repo.status("s-itaville", "WORKING");
    await tiques(repo, av.fn, new Date(QUEDA.getTime() + 2 * 60_000), 30);

    expect(av.chamadas).toHaveLength(0);
    expect(repo.eventos.map((e) => e.event_type)).toEqual([EVENTO_FORA, EVENTO_VOLTOU]);
    expect(repo.eventos[1]!.payload.avisado).toBe(false);
  });

  it("as sessões abandonadas de produção nunca alarmam nem gravam nada", async () => {
    const repo = producao();
    const av = avisador();
    await tiques(repo, av.fn, QUEDA, 120);
    expect(av.chamadas).toHaveLength(0);
    expect(repo.gravacoes).toBe(0);
  });

  it("sessão nova em SCAN_QR_CODE, nunca usada, não alarma", async () => {
    const repo = producao();
    repo.sessoesAtuais.push(sessao("s-nova", AVANT, "org_bd014ed4_novaqr", "SCAN_QR_CODE"));
    const av = avisador();
    await tiques(repo, av.fn, QUEDA, 60);
    expect(av.chamadas).toHaveLength(0);
  });
});

describe("o relógio não é enganado", () => {
  it("sessão oscilando FAILED/STARTING alarma do mesmo jeito em 10 min", async () => {
    const repo = producao();
    const av = avisador();
    for (let i = 0; i < 20; i++) {
      repo.status("s-itaville", i % 2 === 0 ? "FAILED" : "STARTING");
      await tiques(repo, av.fn, new Date(QUEDA.getTime() + i * 60_000), 1);
    }
    const caiu = av.chamadas.filter((c) => c.tipo === "caiu");
    expect(caiu).toHaveLength(1);
    expect(caiu[0]!.agora.getTime() - QUEDA.getTime()).toBe(TOLERANCIA_MIN * 60_000);
  });
});

// ─── leitura que falha não é zero ──────────────────────────────────────────

describe("quando o banco não responde", () => {
  it("sem conseguir ler o estado, não decide nada (nem avisa, nem grava)", async () => {
    const repo = producao();
    repo.status("s-itaville", "FAILED");
    repo.falharEstados = true;
    const av = avisador();
    const [r] = await tiques(repo, av.fn, QUEDA, 1);
    expect(r!.errors.join()).toMatch(/estado/);
    expect(repo.gravacoes).toBe(0);
    expect(av.chamadas).toHaveLength(0);
  });

  it("sem conseguir ler as sessões, não decide nada", async () => {
    const repo = producao();
    repo.falharSessoes = true;
    const [r] = await tiques(repo, avisador().fn, QUEDA, 1);
    expect(r!.errors.join()).toMatch(/channel_sessions/);
    expect(repo.gravacoes).toBe(0);
  });

  it("sem conseguir ler as mensagens, não abre (e não trata como abandonada pra sempre)", async () => {
    const repo = producao();
    repo.status("s-itaville", "FAILED");
    repo.falharMovimento = true;
    const av = avisador();
    await tiques(repo, av.fn, QUEDA, 3);
    expect(repo.gravacoes).toBe(0);

    // a leitura volta e o relógio começa dali.
    repo.falharMovimento = false;
    await tiques(repo, av.fn, new Date(QUEDA.getTime() + 3 * 60_000), 11);
    expect(av.chamadas.filter((c) => c.tipo === "caiu")).toHaveLength(1);
  });
});

describe("quando nenhum canal aceita o aviso", () => {
  it("não dá a queda por avisada: tenta de novo no tique seguinte", async () => {
    const repo = producao();
    repo.status("s-itaville", "FAILED");
    let canais: string[] = [];
    const chamadas: Aviso[] = [];
    const fn: Avisar = async (a) => {
      chamadas.push(a);
      return canais;
    };
    await tiques(repo, fn, QUEDA, 13); // 01h19, 01h20, 01h21 sem canal
    expect(chamadas).toHaveLength(3);
    expect(repo.eventos.map((e) => e.event_type)).toEqual([EVENTO_FORA]);

    canais = ["email"];
    await tiques(repo, fn, new Date(QUEDA.getTime() + 13 * 60_000), 30);
    expect(chamadas).toHaveLength(4);
    expect(repo.eventos.map((e) => e.event_type)).toEqual([EVENTO_FORA, EVENTO_ALARMADA]);
  });
});

// ─── o texto e os canais ───────────────────────────────────────────────────

describe("o texto que o gestor lê", () => {
  const s = sessao("s-itaville", ITAVILLE, "org_4b5162b2_1feedd", "FAILED");

  it("diz desde quando caiu, em horário de Brasília, e o que fazer", () => {
    const t = montarTexto(
      { tipo: "caiu", sessao: s, foraDesde: QUEDA, agora: new Date(QUEDA.getTime() + 10 * 60_000) },
      "Itaville",
    );
    expect(t.titulo).toContain("Itaville");
    expect(t.titulo).toMatch(/caiu/);
    expect(t.corpo).toContain("FAILED");
    expect(t.corpo).toContain("01:09");
    expect(t.corpo).toContain("há 10 min");
    expect(t.corpo).toMatch(/avisos aos corretores/);
    expect(t.corpo).toMatch(/WAHA/);
  });

  it("na volta diz quanto tempo ficou fora", () => {
    const t = montarTexto(
      {
        tipo: "voltou",
        sessao: { ...s, status: "WORKING" },
        foraDesde: QUEDA,
        agora: new Date("2026-12-14T09:55:00Z"),
      },
      "Itaville",
    );
    expect(t.titulo).toMatch(/voltou/);
    expect(t.corpo).toContain("06:55");
    expect(t.corpo).toContain("346 min");
  });
});

describe("os canais", () => {
  it("o módulo não importa nada que mande pelo WhatsApp", () => {
    const fonte = readFileSync(join(process.cwd(), "lib/ops/alarme-sessao.ts"), "utf8");
    expect(fonte).not.toMatch(/from ["']@\/lib\/waha/);
    expect(fonte).not.toMatch(/sendWAHA/);
  });

  /** Um admin client de mentira, só com o que o avisador lê. */
  function adminFake(opts: { email?: string | null } = {}) {
    const tabelas: Record<string, unknown> = {
      organizations: { display_name: "Itaville", legal_name: null, slug: "itaville" },
      user_organizations: [{ user_id: "u-darlei" }],
    };
    const builder = (tabela: string) => {
      const b: Record<string, unknown> = {};
      for (const m of ["select", "eq", "is", "in", "order", "limit"]) b[m] = () => b;
      b.maybeSingle = async () => ({ data: tabelas[tabela], error: null });
      b.then = (res: (v: unknown) => unknown) => res({ data: tabelas[tabela], error: null });
      return b;
    };
    return {
      from: builder,
      auth: {
        admin: {
          getUserById: async () => ({
            data: { user: opts.email === null ? null : { email: opts.email ?? "gestor@exemplo.com" } },
          }),
        },
      },
    } as never;
  }

  const aviso: Aviso = {
    tipo: "caiu",
    sessao: sessao("s-itaville", ITAVILLE, "org_4b5162b2_1feedd", "FAILED"),
    foraDesde: QUEDA,
    agora: new Date(QUEDA.getTime() + 10 * 60_000),
  };

  it("manda push, e-mail e Sentry, e diz quais aceitaram", async () => {
    sendPushToUser.mockResolvedValue(1);
    sendEmail.mockResolvedValue({ ok: true, id: "x" });
    const canais = await avisarForaDoWhatsApp(adminFake())(aviso);
    expect(canais).toEqual(["push", "email", "sentry"]);
    expect(sendEmail.mock.calls[0]![0].to).toEqual(["gestor@exemplo.com"]);
    expect(sendEmail.mock.calls[0]![0].subject).toContain("Itaville");
    expect(captureMessage.mock.calls[0]![1].level).toBe("error");
  });

  it("cada queda é um issue novo no Sentry (fingerprint leva o início da queda)", async () => {
    sendPushToUser.mockResolvedValue(0);
    sendEmail.mockResolvedValue({ ok: false, error: "not_configured" });
    await avisarForaDoWhatsApp(adminFake())(aviso);
    await avisarForaDoWhatsApp(adminFake())({ ...aviso, foraDesde: new Date(QUEDA.getTime() + 86_400_000) });
    const [a, b] = captureMessage.mock.calls.map((c) => c[1].fingerprint.join("|"));
    expect(a).not.toBe(b);
  });

  it("hoje (sem Resend e sem push assinado) o Sentry segura o aviso", async () => {
    sendPushToUser.mockResolvedValue(0);
    sendEmail.mockResolvedValue({ ok: false, error: "not_configured" });
    expect(await avisarForaDoWhatsApp(adminFake())(aviso)).toEqual(["sentry"]);
  });

  it("sem canal nenhum devolve vazio, pra varredura tentar de novo", async () => {
    sentryLigado = false;
    sendPushToUser.mockResolvedValue(0);
    sendEmail.mockResolvedValue({ ok: false, error: "not_configured" });
    expect(await avisarForaDoWhatsApp(adminFake({ email: null }))(aviso)).toEqual([]);
  });
});

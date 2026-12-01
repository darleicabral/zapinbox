/**
 * @vitest-environment node
 *
 * Regressão de 30/11/2026: o gerente marcava folga, a RLS (UPDATE só de admin)
 * ignorava o UPDATE sem erro, e a rota respondia sucesso e gravava audit.
 * O duplo imita essa RLS: o client de sessão lê, mas não altera nada.
 */
import { beforeEach, expect, it, vi } from "vitest";

type Linha = Record<string, unknown>;
const h = vi.hoisted(() => ({
  papel: "manager",
  linhas: [] as Record<string, unknown>[],
  adminGrava: true,
  audit: vi.fn(),
}));

function cliente(grava: () => boolean) {
  return {
    from() {
      let patch: Linha | null = null;
      const filtros: ((r: Linha) => boolean)[] = [];
      const roda = () => {
        const alvo = h.linhas.filter((r) => filtros.every((f) => f(r)));
        if (!patch) return alvo;
        if (!grava()) return [];
        for (const r of alvo) Object.assign(r, patch);
        return alvo;
      };
      const api = {
        select() {
          return api;
        },
        update(p: Linha) {
          patch = p;
          return api;
        },
        eq(c: string, v: unknown) {
          filtros.push((r) => r[c] === v);
          return api;
        },
        is(c: string, v: unknown) {
          filtros.push((r) => (r[c] ?? null) === v);
          return api;
        },
        async maybeSingle() {
          return { data: roda()[0] ?? null, error: null };
        },
        then(ok: (v: unknown) => void) {
          ok({ data: roda(), error: null });
        },
      };
      return api;
    },
  };
}

vi.mock("@/lib/audit", () => ({ audit: h.audit }));
vi.mock("@/lib/auth/server", () => ({
  loadAuthUser: async () => ({ id: "gestor" }),
  resolveActiveOrg: async () => ({ orgId: "org1", role: h.papel }),
}));
vi.mock("@/lib/supabase/server", () => ({ createClient: async () => cliente(() => h.papel === "admin") }));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => cliente(() => h.adminGrava) }));

import { PATCH } from "@/app/api/v1/team/[user_id]/rotation/route";
import { PATCH as PATCH_FONE } from "@/app/api/v1/team/[user_id]/notify-phone/route";
import { PATCH as PATCH_NIVEL } from "@/app/api/v1/team/[user_id]/role/route";
import { estaDeFolga } from "@/lib/attendance/folga";

const ATE = "2030-01-01T03:00:00.000Z";
const chama = (user_id: string, paused_until: string | null = ATE) =>
  PATCH(
    new Request("http://x", { method: "PATCH", body: JSON.stringify({ paused_until }) }) as never,
    { params: Promise.resolve({ user_id }) },
  );

beforeEach(() => {
  h.papel = "manager";
  h.adminGrava = true;
  h.audit.mockClear();
  h.linhas = [
    { id: "1", organization_id: "org1", user_id: "robson", role: "agent", revoked_at: null },
    { id: "2", organization_id: "org1", user_id: "dono", role: "admin", revoked_at: null },
    { id: "3", organization_id: "org2", user_id: "outro", role: "agent", revoked_at: null },
  ];
});

it("folga marcada pelo gerente fica gravada, e só nesse campo", async () => {
  expect((await chama("robson")).status).toBe(200);
  expect(h.linhas[0]).toMatchObject({ rotation_paused_until: ATE, role: "agent" });
  expect(h.audit).toHaveBeenCalledTimes(1);
});

it("gerente reativa", async () => {
  h.linhas[0]!.rotation_paused_until = ATE;
  expect((await chama("robson", null)).status).toBe(200);
  expect(h.linhas[0]!.rotation_paused_until).toBeNull();
});

it("nada gravado vira erro, sem audit", async () => {
  h.adminGrava = false;
  expect((await chama("robson")).status).toBe(409);
  expect(h.audit).not.toHaveBeenCalled();
});

it.each([
  ["agent", "robson", 403],
  ["viewer", "robson", 403],
  ["manager", "dono", 403],
  ["manager", "outro", 404],
])("%s sobre %s responde %i e não grava", async (papel, alvo, status) => {
  h.papel = papel;
  expect((await chama(alvo)).status).toBe(status);
  expect(h.linhas.every((r) => !r.rotation_paused_until)).toBe(true);
  expect(h.audit).not.toHaveBeenCalled();
});

const manda = (rota: typeof PATCH, user_id: string, body: Linha) =>
  rota(new Request("http://x", { method: "PATCH", body: JSON.stringify(body) }) as never, {
    params: Promise.resolve({ user_id }),
  });
const FONE = { notify_whatsapp_e164: "+5531999998888" };

it("telefone definido pelo gerente fica gravado", async () => {
  expect((await manda(PATCH_FONE, "robson", FONE)).status).toBe(200);
  expect(h.linhas[0]).toMatchObject({ ...FONE, role: "agent" });
});

it("telefone não gravado vira erro, sem audit", async () => {
  h.adminGrava = false;
  expect((await manda(PATCH_FONE, "robson", FONE)).status).toBe(409);
  expect(h.audit).not.toHaveBeenCalled();
});

it.each([
  ["agent", "robson", 403],
  ["manager", "dono", 403],
  ["manager", "outro", 404],
])("telefone: %s sobre %s responde %i", async (papel, alvo, status) => {
  h.papel = papel;
  expect((await manda(PATCH_FONE, alvo, FONE)).status).toBe(status);
  expect(h.linhas.every((r) => !r.notify_whatsapp_e164)).toBe(true);
});

it.each([
  ["agent", 403, "agent"],
  ["manager", 403, "agent"],
  ["admin", 200, "manager"],
])("nível: %s responde %i", async (papel, status, final) => {
  h.papel = papel;
  expect((await manda(PATCH_NIVEL, "robson", { role: "manager" })).status).toBe(status);
  expect(h.linhas[0]!.role).toBe(final);
  expect(h.audit).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
});

it("folga vale só no futuro", () => {
  const agora = new Date("2026-12-01T03:00:00.000Z");
  expect(estaDeFolga("2026-12-01T03:00:01.000Z", agora)).toBe(true);
  expect(estaDeFolga("2026-12-01T03:00:00.000Z", agora)).toBe(false);
  expect(estaDeFolga(null, agora)).toBe(false);
});

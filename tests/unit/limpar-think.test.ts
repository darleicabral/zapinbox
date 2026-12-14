/**
 * @vitest-environment node
 *
 * 14/12/2026 — "</think>" chegando no WhatsApp do lead, colado entre duas falas.
 * Os casos abaixo são os textos reais (Avant, 30/09 a 13/12/2026).
 */
import { describe, expect, it, vi } from "vitest";

// finalize.ts puxa lib/env, que valida na IMPORTAÇÃO (mesmo truque de balloes-resposta.test.ts).
vi.mock("@/lib/env", () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: "https://exemplo.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "teste",
    NEXT_PUBLIC_APP_URL: "http://localhost:3000",
    INTERNAL_SECRET: "teste",
  },
}));

import { limparMarcasDePensamento, splitIntoBalloons } from "@/lib/ai/runtime/finalize";

describe("marca de pensamento nunca chega ao lead", () => {
  it("etiqueta solta entre duas falas vira dois balões, sem perder nenhuma", () => {
    const texto =
      "Só confirmando aqui a disponibilidade da agenda para quarta-feira à tarde.</think>Vou te encaminhar pro Cleber, nosso corretor, ele já te chama aqui no WhatsApp pra continuar 👍";
    expect(splitIntoBalloons(texto)).toEqual([
      "Só confirmando aqui a disponibilidade da agenda para quarta-feira à tarde.",
      "Vou te encaminhar pro Cleber, nosso corretor, ele já te chama aqui no WhatsApp pra continuar 👍",
    ]);
  });

  it("etiqueta no começo some", () => {
    expect(
      splitIntoBalloons("</think>Quer que eu te passe pro corretor pra ele ver com você essa parte da forma de pagamento?"),
    ).toEqual(["Quer que eu te passe pro corretor pra ele ver com você essa parte da forma de pagamento?"]);
  });

  it("bloco completo de pensamento sai inteiro, com o conteúdo", () => {
    expect(
      splitIntoBalloons("<think>vou puxar a visita agora</think>Qual dia fica melhor pra você?"),
    ).toEqual(["Qual dia fica melhor pra você?"]);
  });

  it("variações de grafia também saem", () => {
    const limpo = limparMarcasDePensamento("Oi!< /think >Tudo bem?<THINKING>x</thinking>Até");
    expect(limpo).not.toMatch(/think/i);
    expect(splitIntoBalloons("Oi!< /think >Tudo bem?")).toEqual(["Oi!", "Tudo bem?"]);
  });

  it("texto normal não muda", () => {
    const t = "Olá, tudo bem? 😊 Aqui é a Ani, atendente virtual da Avant.\n\nEsse é o de 2 quartos no Cabral, R$ 235.000.";
    expect(limparMarcasDePensamento(t)).toBe(t);
    expect(splitIntoBalloons(t)).toHaveLength(2);
  });
});

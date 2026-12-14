/**
 * Quem ja falava com o lead pelo proprio aparelho, no numero compartilhado.
 *
 * Saiu de parados.ts em 14/12/2026 porque o encaminhamento por falta de
 * resposta (followup.ts) usa a mesma regra: "o lead nunca deve passar adiante"
 * (Darlei, 04/09/2026). Morar aqui evita o ciclo followup -> parados -> followup.
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { splitSenderPrefix } from "@/lib/ai/runtime/history";
import { listAuthUsersByIds } from "@/lib/auth/admin-users";

/** Sem acento e em minúscula, pra comparar "Cléber" com "cleber". */
function chaveDeNome(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .trim()
    .toLowerCase();
}

/**
 * Primeiro nome que aparece no prefixo "*Nome:*" das saídas humanas, da mais
 * recente pra trás. É a convenção que o corretor usa ao escrever pelo aparelho
 * dele no número compartilhado, e a mesma que `splitSenderPrefix` já entende.
 */
export function nomeDoCorretorNaConversa(corpos: (string | null)[]): string | null {
  for (const corpo of corpos) {
    const { sender } = splitSenderPrefix((corpo ?? "").trim());
    if (sender) {
      const primeiro = sender.split(/\s+/)[0] ?? "";
      if (primeiro.length >= 2) return primeiro;
    }
  }
  return null;
}

/**
 * Casa o nome do prefixo com um membro da equipe. Só devolve quando é
 * INEQUÍVOCO: dois "Marcos" na equipe e o resgate volta pro rodízio, porque
 * chutar entre eles é pior que sortear.
 */
export function casarNomeComMembro(
  nome: string | null,
  membros: { user_id: string; primeiro_nome: string | null }[],
): string | null {
  if (!nome) return null;
  const alvo = chaveDeNome(nome);
  const casam = membros.filter((m) => m.primeiro_nome && chaveDeNome(m.primeiro_nome) === alvo);
  return casam.length === 1 ? casam[0]!.user_id : null;
}

/**
 * O corretor que já falou nesta conversa pelo próprio aparelho, se der pra
 * saber com certeza quem foi. Qualquer dúvida devolve null e o rodízio decide.
 */
export async function corretorQueJaAtendeu(
  admin: SupabaseClient,
  organizationId: string,
  conversationId: string,
): Promise<string | null> {
  const { data: saidas } = await admin
    .from("messages")
    .select("body, sent_via")
    .eq("organization_id", organizationId)
    .eq("conversation_id", conversationId)
    .eq("direction", "outbound")
    .in("sent_via", ["external_device", "user"])
    .order("created_at", { ascending: false })
    .limit(10);
  const corpos = ((saidas ?? []) as { body: string | null }[]).map((m) => m.body);
  const nome = nomeDoCorretorNaConversa(corpos);
  if (!nome) return null;

  const { data: membros } = await admin
    .from("user_organizations")
    .select("user_id, role")
    .eq("organization_id", organizationId)
    .is("revoked_at", null)
    .in("role", ["agent", "manager"]); // admin (o Dono) nunca atende lead
  const ids = ((membros ?? []) as { user_id: string }[]).map((m) => m.user_id);
  if (ids.length === 0) return null;

  const usuarios = await listAuthUsersByIds(admin, ids);
  const comNome = usuarios.map((u) => {
    const meta = u.raw_user_meta_data ?? null;
    const full =
      (typeof meta?.full_name === "string" && meta.full_name) ||
      (typeof meta?.name === "string" && meta.name) ||
      "";
    return { user_id: u.id, primeiro_nome: full.trim().split(/\s+/)[0] || null };
  });
  return casarNomeComMembro(nome, comNome);
}

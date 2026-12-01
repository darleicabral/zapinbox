"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Phone, ArrowRight, CaretDown, Check } from "@/lib/ui/icons";
import { useAuth, useActiveOrg } from "@/hooks/auth/AuthProvider";
import { estaDeFolga } from "@/lib/attendance/folga";
import { hasPosvendaModule } from "@/lib/modules";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAssignConversation } from "@/hooks/inbox/useAssignConversation";
import { useClaimConversation } from "@/hooks/inbox/useClaimConversation";
import { useTeamMembers } from "@/hooks/team/useTeamMembers";
import { useReleaseConversation } from "@/hooks/inbox/useReleaseConversation";
import { useCloseConversation } from "@/hooks/inbox/useCloseConversation";
import { useOpenLead } from "@/hooks/inbox/useOpenLead";
import { newLeadRouteFor } from "@/lib/kanban/new-lead-handoff";
import type { ConversationWithContact } from "@/hooks/inbox/useConversationsRealtime";

interface Props {
  conversation: ConversationWithContact;
}

const STATUS_LABEL: Record<string, string> = {
  open: "Aberta",
  claimed: "Em atendimento",
  ai_handling: "IA atendendo",
  closed: "Fechada",
  archived: "Arquivada",
};

/** Sinalização de triagem gravada pela IA em conversations.metadata.triagem. */
interface Triagem {
  assunto?: string;
  categoria_sugerida?: string;
  nivel_sugerido?: "Verde" | "Amarelo" | "Vermelho";
  resumo?: string;
}
const NIVEL_STYLE: Record<string, string> = {
  Vermelho: "border-error/40 bg-error-bg text-error-fg",
  Amarelo: "border-warning/40 bg-warning-bg text-warning-fg",
  Verde: "border-success/40 bg-success-bg text-success-fg",
};

export function ConversationHeader({ conversation }: Props) {
  const { user } = useAuth();
  const activeOrg = useActiveOrg();
  const isPosvenda = hasPosvendaModule(activeOrg?.orgId);
  const router = useRouter();
  const claim = useClaimConversation();
  const assign = useAssignConversation();
  const { data: equipe } = useTeamMembers();
  const release = useReleaseConversation();
  const close = useCloseConversation();
  const openLead = useOpenLead();

  const c = conversation.contacts ?? null;
  const displayName = c?.display_name?.trim() || c?.name?.trim() || c?.phone_number || "Sem nome";
  const phone = c?.phone_number ?? null;
  const status = conversation.status;
  const isMineAssigned = conversation.assigned_to_user_id === user.id;
  const isOpen = status === "open" || conversation.assigned_to_user_id == null;

  // Quem pode receber lead: membro ativo que ATENDE. Admin fica fora — "o dono
  // não é corretor" (Darlei, 03/09/2026). Pra assumir você mesmo tem o Assumir.
  const corretores = (equipe?.data ?? []).filter(
    (m) => !m.revoked_at && (m.role === "agent" || m.role === "manager"),
  );
  const donoAtual = corretores.find((m) => m.user_id === conversation.assigned_to_user_id);
  const nomeCurto = (m: { full_name: string | null; email: string | null }) =>
    m.full_name?.trim().split(/\s+/)[0] || m.email?.split("@")[0] || "sem nome";

  const triagem = (conversation as unknown as { metadata?: { triagem?: Triagem } }).metadata
    ?.triagem;

  async function onOpenLead() {
    try {
      const info = (await openLead.mutateAsync({ conversation_id: conversation.id })).data;
      if (info.reincidente) {
        toast.warning(
          `Cliente reincidente — abrindo o atendimento já existente${info.external_id ? ` (${info.external_id})` : ""}.`,
        );
      }
      // Reincidente vai pro card existente; o resto abre a tela de Novo
      // Atendimento com contato + triagem já preenchidos (editáveis).
      router.push(newLeadRouteFor(info));
    } catch {
      // erro já mostrado pelo hook
    }
  }

  return (
    <div className="flex flex-col border-b border-border bg-surface">
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-sm font-semibold">{displayName}</h2>
            <Badge variant="outline" className="h-4 px-1.5 text-[10px]">
              {STATUS_LABEL[status] ?? status}
            </Badge>
          </div>
          {phone && (
            <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
              <Phone size={11} weight="regular" aria-hidden /> {phone}
            </p>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isPosvenda && (
            <Button size="sm" variant="default" disabled={openLead.isPending} onClick={onOpenLead}>
              {openLead.isPending ? "Abrindo…" : "Abrir atendimento"}
            </Button>
          )}
          {/* Atribuir a OUTRA pessoa. O rodízio automático só pega conversa
              nova; isto é o que aciona um corretor pra lead parado no acervo, e
              manda o mesmo aviso no WhatsApp dele. */}
          {!isPosvenda && corretores.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button size="sm" variant="outline" disabled={assign.isPending}>
                  {assign.isPending
                    ? "Atribuindo…"
                    : donoAtual
                      ? `Com ${nomeCurto(donoAtual)}`
                      : "Atribuir"}
                  <CaretDown size={12} weight="regular" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuLabel>Atribuir e avisar no WhatsApp</DropdownMenuLabel>
                {corretores.map((m) => {
                  const ehDono = m.user_id === conversation.assigned_to_user_id;
                  return (
                    <DropdownMenuItem
                      key={m.user_id}
                      onSelect={() =>
                        assign.mutate({
                          conversation_id: conversation.id,
                          user_id: m.user_id,
                          nome_do_corretor: nomeCurto(m),
                          de_folga: estaDeFolga(m.rotation_paused_until),
                        })
                      }
                    >
                      <span className="flex-1 truncate">
                        {m.full_name?.trim() || m.email || m.user_id.slice(0, 8)}
                      </span>
                      {ehDono && <Check size={12} weight="bold" aria-hidden />}
                      {estaDeFolga(m.rotation_paused_until) && (
                        <span className="text-xs text-warning-fg">de folga</span>
                      )}
                      {!m.notify_whatsapp_e164 && (
                        <span className="text-xs text-muted-foreground">sem zap</span>
                      )}
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          {/* Assumir/Liberar só fazem sentido com vários atendentes disputando a
              fila. Em tenant de atendente único (pós-venda Itaville) some. */}
          {!isPosvenda && isOpen && (
            <Button
              size="sm"
              variant="outline"
              disabled={claim.isPending}
              onClick={() =>
                claim.mutate({
                  conversation_id: conversation.id,
                  expected_assignee: conversation.assigned_to_user_id,
                })
              }
            >
              Assumir
            </Button>
          )}
          {!isPosvenda && isMineAssigned && (
            <Button
              size="sm"
              variant="outline"
              disabled={release.isPending}
              onClick={() => release.mutate({ conversation_id: conversation.id })}
            >
              Liberar
            </Button>
          )}
          {status !== "closed" && status !== "archived" && (
            <Button
              size="sm"
              variant="outline"
              disabled={close.isPending}
              onClick={() => {
                if (confirm("Fechar esta conversa?")) {
                  close.mutate({ conversation_id: conversation.id });
                }
              }}
            >
              Fechar
            </Button>
          )}
          {c?.id && (
            <Button asChild size="sm" variant="ghost">
              <Link href={`/app/contacts/${c.id}`} className="flex items-center gap-1">
                Ver contato
                <ArrowRight size={12} weight="regular" aria-hidden />
              </Link>
            </Button>
          )}
        </div>
      </div>

      {/* Sinalização de triagem da IA (só sinaliza; a atendente decide abrir). */}
      {triagem?.assunto && (
        <div
          className={`mx-4 mb-3 flex flex-wrap items-center gap-2 rounded-md border px-3 py-2 text-xs ${
            triagem.nivel_sugerido
              ? NIVEL_STYLE[triagem.nivel_sugerido]
              : "bg-surface-muted/40 border-border text-text-muted"
          }`}
        >
          <span className="font-semibold uppercase tracking-wide">Triagem IA</span>
          <span className="font-medium">{triagem.assunto}</span>
          {triagem.nivel_sugerido && (
            <span className="border-current/30 rounded-full border px-1.5 py-0.5 text-[10px] font-semibold">
              {triagem.nivel_sugerido}
            </span>
          )}
          {triagem.resumo && (
            <span className="w-full text-[11px] opacity-80">{triagem.resumo}</span>
          )}
        </div>
      )}
    </div>
  );
}

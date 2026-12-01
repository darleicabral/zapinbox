"use client";
import { useState } from "react";
import { toast } from "sonner";

import { useTeamMembers, type TeamMember } from "@/hooks/team/useTeamMembers";
import { useChangeRole } from "@/hooks/team/useChangeRole";
import { useRevokeMember } from "@/hooks/team/useRevokeMember";
import { useSetNotifyPhone } from "@/hooks/team/useSetNotifyPhone";
import { useSetMemberChannels } from "@/hooks/team/useSetMemberChannels";
import { useSetRotationPause } from "@/hooks/team/useSetRotationPause";
import { useChannelSessions, type ChannelSession } from "@/hooks/channels/useChannelSessions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { RoleCapabilities, ROLE_LABEL } from "@/components/team/RoleCapabilities";
import { useActiveOrg } from "@/hooks/auth/AuthProvider";
import { canChangeRole } from "@/lib/auth/permissions";
import { ROLES, type Role } from "@/lib/schemas/team";
import { DotsThree } from "@/lib/ui/icons";

interface Props {
  currentUserId: string;
  canManage: boolean;
}

/** Nome curto do número, como a pessoa reconhece na tela. */
function channelLabel(c: ChannelSession): string {
  return c.display_name?.trim() || c.phone_number || c.waha_session_name;
}

export function TeamMembersClient({ currentUserId, canManage }: Props) {
  const { data, isLoading, isError } = useTeamMembers();
  const { data: channels } = useChannelSessions();
  const changeRole = useChangeRole();
  const podeMudarNivel = canChangeRole(useActiveOrg()?.role);
  const revoke = useRevokeMember();
  const setNotifyPhone = useSetNotifyPhone();
  const setChannels = useSetMemberChannels();
  const setRotationPause = useSetRotationPause();

  const [roleDialog, setRoleDialog] = useState<TeamMember | null>(null);
  const [rotationDialog, setRotationDialog] = useState<TeamMember | null>(null);
  const [pendingPausedDate, setPendingPausedDate] = useState("");
  const [revokeDialog, setRevokeDialog] = useState<TeamMember | null>(null);
  const [pendingRole, setPendingRole] = useState<Role>("agent");
  const [phoneDialog, setPhoneDialog] = useState<TeamMember | null>(null);
  const [pendingPhone, setPendingPhone] = useState("");
  const [channelDialog, setChannelDialog] = useState<TeamMember | null>(null);
  const [pendingChannels, setPendingChannels] = useState<string[]>([]);

  const channelList = channels ?? [];
  const channelName = (id: string) => {
    const c = channelList.find((x) => x.id === id);
    return c ? channelLabel(c) : id.slice(0, 8);
  };
  // Folga (0032): pausado enquanto a data for futura. Só agent/manager entram na roleta.
  const roletaPausada = (m: TeamMember): boolean =>
    !!m.rotation_paused_until && new Date(m.rotation_paused_until) > new Date();
  const entraNaRoleta = (m: TeamMember): boolean =>
    (m.role as Role) === "agent" || (m.role as Role) === "manager";

  if (isLoading) {
    return <p className="text-sm text-muted-foreground">Carregando…</p>;
  }
  if (isError) {
    return <p className="text-sm text-destructive">Erro ao carregar membros.</p>;
  }
  const members = data?.data ?? [];
  if (members.length === 0) {
    return <p className="text-sm text-muted-foreground">Nenhum membro ativo.</p>;
  }

  return (
    <>
      <div className="rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Membro</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>WhatsApp (avisos)</TableHead>
              <TableHead>Números que vê</TableHead>
              <TableHead>Status</TableHead>
              <TableHead>Última atividade</TableHead>
              {canManage ? <TableHead className="w-[80px]" /> : null}
            </TableRow>
          </TableHeader>
          <TableBody>
            {members.map((m) => (
              <TableRow key={m.user_id}>
                <TableCell>
                  <div className="font-medium">
                    {m.full_name ?? m.email ?? m.user_id.slice(0, 8)}
                  </div>
                  {m.email ? <div className="text-xs text-muted-foreground">{m.email}</div> : null}
                </TableCell>
                <TableCell>
                  <Badge variant="secondary">{ROLE_LABEL[m.role as Role] ?? m.role}</Badge>
                  {roletaPausada(m) ? (
                    <div className="mt-1">
                      <span className="inline-flex items-center rounded-md border border-warning bg-warning-bg px-1.5 py-0.5 text-[11px] font-medium text-warning-fg">
                        Fora da roleta até{" "}
                        {new Date(m.rotation_paused_until!).toLocaleDateString("pt-BR")}
                      </span>
                    </div>
                  ) : null}
                </TableCell>
                <TableCell className="text-sm">
                  {m.notify_whatsapp_e164 ? (
                    <span className="tabular-nums">{m.notify_whatsapp_e164}</span>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>
                <TableCell className="text-sm">
                  {/* Gerente/admin vê tudo por papel: atribuição não se aplica. */}
                  {(m.role as Role) === "manager" || (m.role as Role) === "admin" ? (
                    <span className="text-muted-foreground">Todos (por nível)</span>
                  ) : m.channel_session_ids.length === 0 ? (
                    <span className="text-muted-foreground">Todos</span>
                  ) : (
                    <div className="flex flex-wrap gap-1">
                      {m.channel_session_ids.map((id) => (
                        <Badge key={id} variant="neutral">
                          {channelName(id)}
                        </Badge>
                      ))}
                    </div>
                  )}
                </TableCell>
                <TableCell>
                  {m.accepted_at ? (
                    <Badge variant="default">Aceito</Badge>
                  ) : (
                    <Badge variant="outline">Pendente</Badge>
                  )}
                </TableCell>
                <TableCell className="text-sm text-muted-foreground">
                  {m.last_sign_in_at ? new Date(m.last_sign_in_at).toLocaleString("pt-BR") : "—"}
                </TableCell>
                {canManage ? (
                  <TableCell>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button variant="ghost" size="icon" aria-label="Ações">
                          <DotsThree size={20} />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        <DropdownMenuItem
                          onClick={() => {
                            setPendingPhone(m.notify_whatsapp_e164 ?? "");
                            setPhoneDialog(m);
                          }}
                        >
                          Definir WhatsApp de avisos
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          onClick={() => {
                            setPendingChannels(m.channel_session_ids);
                            setChannelDialog(m);
                          }}
                        >
                          Definir números que vê
                        </DropdownMenuItem>
                        {entraNaRoleta(m) ? (
                          roletaPausada(m) ? (
                            <DropdownMenuItem
                              onClick={async () => {
                                try {
                                  await setRotationPause.mutateAsync({
                                    userId: m.user_id,
                                    pausedUntil: null,
                                  });
                                  toast.success("Reativado na roleta.");
                                } catch {
                                  /* showApiError já disparou */
                                }
                              }}
                            >
                              Reativar na roleta
                            </DropdownMenuItem>
                          ) : (
                            <DropdownMenuItem
                              onClick={() => {
                                setPendingPausedDate("");
                                setRotationDialog(m);
                              }}
                            >
                              Pausar da roleta (folga)
                            </DropdownMenuItem>
                          )
                        ) : null}
                        {m.user_id !== currentUserId ? (
                          <>
                            {podeMudarNivel ? (
                              <DropdownMenuItem
                                onClick={() => {
                                  setPendingRole(m.role as Role);
                                  setRoleDialog(m);
                                }}
                              >
                                Mudar nível
                              </DropdownMenuItem>
                            ) : null}
                            <DropdownMenuItem
                              className="text-destructive focus:text-destructive"
                              onClick={() => setRevokeDialog(m)}
                            >
                              Revogar acesso
                            </DropdownMenuItem>
                          </>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </TableCell>
                ) : null}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      <Dialog open={!!roleDialog} onOpenChange={(o) => !o && setRoleDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Mudar nível de acesso</DialogTitle>
            <DialogDescription>
              {roleDialog?.email ?? roleDialog?.user_id} — escolha o novo nível.
            </DialogDescription>
          </DialogHeader>
          <Select value={pendingRole} onValueChange={(v) => setPendingRole(v as Role)}>
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {ROLES.map((r) => (
                <SelectItem key={r} value={r}>
                  {ROLE_LABEL[r]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <RoleCapabilities role={pendingRole} />
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRoleDialog(null)}>
              Cancelar
            </Button>
            <Button
              disabled={changeRole.isPending}
              onClick={async () => {
                if (!roleDialog) return;
                try {
                  await changeRole.mutateAsync({ userId: roleDialog.user_id, role: pendingRole });
                  toast.success("Role atualizada.");
                  setRoleDialog(null);
                } catch {
                  /* showApiError already triggered */
                }
              }}
            >
              Salvar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!rotationDialog} onOpenChange={(o) => !o && setRotationDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Pausar da roleta (folga)</DialogTitle>
            <DialogDescription>
              {rotationDialog?.full_name ?? rotationDialog?.email} não recebe lead novo até a data
              escolhida. Os leads que já estão com ele continuam com ele. Na data, volta ao rodízio
              sozinho.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="pause-date">Volta em</Label>
            <Input
              id="pause-date"
              type="date"
              value={pendingPausedDate}
              onChange={(e) => setPendingPausedDate(e.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              Ele volta ao rodízio no começo desse dia. Não mexe no acesso dele ao CRM.
            </p>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRotationDialog(null)}>
              Cancelar
            </Button>
            <Button
              disabled={setRotationPause.isPending || !pendingPausedDate}
              onClick={async () => {
                if (!rotationDialog || !pendingPausedDate) return;
                const iso = new Date(`${pendingPausedDate}T00:00:00`).toISOString();
                try {
                  await setRotationPause.mutateAsync({
                    userId: rotationDialog.user_id,
                    pausedUntil: iso,
                  });
                  toast.success("Pausado da roleta.");
                  setRotationDialog(null);
                } catch {
                  /* showApiError já disparou */
                }
              }}
            >
              Pausar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!revokeDialog} onOpenChange={(o) => !o && setRevokeDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Revogar acesso</DialogTitle>
            <DialogDescription>
              {revokeDialog?.email ?? revokeDialog?.user_id} perderá acesso ao tenant. Esta ação
              pode ser desfeita reconvidando o membro.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRevokeDialog(null)}>
              Cancelar
            </Button>
            <Button
              variant="destructive"
              disabled={revoke.isPending}
              onClick={async () => {
                if (!revokeDialog) return;
                try {
                  await revoke.mutateAsync(revokeDialog.user_id);
                  toast.success("Acesso revogado.");
                  setRevokeDialog(null);
                } catch {
                  /* noop */
                }
              }}
            >
              Revogar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!phoneDialog} onOpenChange={(o) => !o && setPhoneDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>WhatsApp de avisos</DialogTitle>
            <DialogDescription>
              Número que recebe o aviso quando um lead é atribuído a{" "}
              {phoneDialog?.full_name ?? phoneDialog?.email ?? "este membro"}. Deixe vazio para
              desativar.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor="notify-phone">Número (formato internacional)</Label>
            <Input
              id="notify-phone"
              placeholder="+5531999998888"
              value={pendingPhone}
              onChange={(e) => setPendingPhone(e.target.value)}
              inputMode="tel"
              autoComplete="tel"
            />
            <p className="text-xs text-muted-foreground">
              Comece com + e o código do país. Ex.: +55 (Brasil) 31 (DDD) e o número.
            </p>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPhoneDialog(null)}>
              Cancelar
            </Button>
            <Button
              disabled={setNotifyPhone.isPending}
              onClick={async () => {
                if (!phoneDialog) return;
                const trimmed = pendingPhone.trim();
                try {
                  await setNotifyPhone.mutateAsync({
                    userId: phoneDialog.user_id,
                    phone: trimmed === "" ? null : trimmed,
                  });
                  toast.success(trimmed === "" ? "WhatsApp removido." : "WhatsApp salvo.");
                  setPhoneDialog(null);
                } catch {
                  /* showApiError already triggered */
                }
              }}
            >
              Salvar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={!!channelDialog} onOpenChange={(o) => !o && setChannelDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Números que {channelDialog?.full_name ?? "este membro"} vê</DialogTitle>
            <DialogDescription>
              Marque os números de WhatsApp desta pessoa. Ela passa a ver apenas as conversas, os
              contatos e os atendimentos desses números.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            {(channelDialog?.role as Role) === "manager" ||
            (channelDialog?.role as Role) === "admin" ? (
              <p className="rounded-md bg-warning-bg px-3 py-2 text-xs text-warning-fg">
                Gerente e administrador veem <strong>todos</strong> os números por causa do nível de
                acesso. Marcar aqui não muda nada para esta pessoa.
              </p>
            ) : null}

            {channelList.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Nenhum número conectado ainda. Conecte em Conexões primeiro.
              </p>
            ) : (
              <div className="space-y-2">
                {channelList.map((c) => (
                  <label
                    key={c.id}
                    className="flex cursor-pointer items-center gap-2.5 rounded-md border border-border px-3 py-2 text-sm"
                  >
                    <input
                      type="checkbox"
                      className="size-4 accent-accent"
                      checked={pendingChannels.includes(c.id)}
                      onChange={(e) =>
                        setPendingChannels((prev) =>
                          e.target.checked ? [...prev, c.id] : prev.filter((x) => x !== c.id),
                        )
                      }
                    />
                    <span className="font-medium">{channelLabel(c)}</span>
                    {c.phone_number && c.display_name ? (
                      <span className="text-xs tabular-nums text-muted-foreground">
                        {c.phone_number}
                      </span>
                    ) : null}
                  </label>
                ))}
              </div>
            )}

            {/* A regra menos óbvia da tela: nada marcado libera tudo. Sem este
                aviso, o gerente desmarca esperando cortar acesso e faz o contrário. */}
            <p className="text-xs text-muted-foreground">
              {pendingChannels.length === 0
                ? "Nenhum marcado = vê TODOS os números (sem restrição)."
                : `Vai ver ${pendingChannels.length} de ${channelList.length} números.`}
            </p>
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setChannelDialog(null)}>
              Cancelar
            </Button>
            <Button
              disabled={setChannels.isPending}
              onClick={async () => {
                if (!channelDialog) return;
                try {
                  await setChannels.mutateAsync({
                    userId: channelDialog.user_id,
                    channelSessionIds: pendingChannels,
                  });
                  toast.success(
                    pendingChannels.length === 0
                      ? "Sem restrição: vê todos os números."
                      : "Números salvos.",
                  );
                  setChannelDialog(null);
                } catch {
                  /* showApiError already triggered */
                }
              }}
            >
              Salvar
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

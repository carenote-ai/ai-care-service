import type { GuardianInviteCreateResponse, GuardianInviteListItem, GuardianInviteStatus, RecipientGuardian } from "@ai-care/contracts";
import { Alert, Badge, Button, Card, ConfirmDialog, ListState, formatKstDateTime, type BadgeTone } from "@ai-care/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ApiError, isForbidden, isInaccessible } from "../../api/index.js";
import { useGuardianInvites, useRecipientEditView, useRecipientGuardians } from "../../features/recipient/queries.js";
import { useServices } from "../../session/SessionProvider.js";

const INVITE_STATUS: Record<GuardianInviteStatus, { label: string; tone: BadgeTone }> = {
  PENDING: { label: "대기", tone: "information" },
  USED: { label: "사용됨", tone: "gray" },
  CANCELLED: { label: "취소됨", tone: "gray" },
  EXPIRED: { label: "만료", tone: "gray" },
};

type Confirming = { kind: "unlink"; guardian: RecipientGuardian } | { kind: "cancel"; invite: GuardianInviteListItem };
type Notice = { tone: "success" | "danger"; text: string };

function messageOf(error: unknown): string {
  if (isForbidden(error)) return "담당 대상자의 보호자만 관리할 수 있습니다.";
  return error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.";
}

/**
 * `ST-040` 보호자 탭(사회복지사에게만 보임, 명세 02 F-RCP-04, 05장 ST-040, 부록 B 356번 `[제안]`, 보안 확인 전, #958).
 * 동작은 관리자 웹 `AD-042` 보호자 탭과 같습니다: 공유 알림 켜기·끄기, 연결된 보호자와 연결 끊기, 초대 코드 만들기·목록·취소.
 * 끊기·취소는 확인 창을 거칩니다. 초대 코드 원문은 만든 직후 이 탭의 상태에만 두고, 탭을 떠나면 다시 볼 수 없습니다(서버도 해시만 저장).
 */
export function GuardianTab({ recipientId, recipientName }: { recipientId: string; recipientName: string }) {
  const { api } = useServices();
  const queryClient = useQueryClient();
  const editView = useRecipientEditView(recipientId, true);
  const guardians = useRecipientGuardians(recipientId);
  const invites = useGuardianInvites(recipientId);
  const [issued, setIssued] = useState<GuardianInviteCreateResponse | null>(null);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = (key: string) => queryClient.invalidateQueries({ queryKey: ["recipients"], predicate: (q) => q.queryKey.includes(key) });

  /** 한 번에 한 동작만 합니다. 실패하면 사유를 탭 위에 보입니다. */
  async function run(action: () => Promise<string | null>, errorText: (error: unknown) => string = messageOf) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      const text = await action();
      setNotice(text ? { tone: "success", text } : null);
    } catch (error) {
      setNotice({ tone: "danger", text: errorText(error) });
    } finally {
      setBusy(false);
      setConfirming(null);
    }
  }

  const alertEnabled = editView.data?.isGuardianAlertEnabled;
  // 공유 알림은 연결된 보호자 계정에만 갑니다(F-ESC-01 3번). 0명이면 켜기를 막고, 켜져 있으면 값은 두고 경고만 합니다.
  // 목록을 불러오는 중이거나 못 불러왔으면 켜기만 막습니다(부록 B 362번 `[제안]`, 이슈 #478).
  const linked = guardians.data ? guardians.data.length > 0 : null;
  const toggleAlert = () =>
    run(async () => {
      const next = await api.updateRecipient(recipientId, { isGuardianAlertEnabled: !alertEnabled });
      await reload("edit-view");
      return next.isGuardianAlertEnabled ? "공유 알림을 켰습니다." : "공유 알림을 껐습니다.";
    });

  const createInvite = () =>
    run(async () => {
      setIssued(await api.createGuardianInvite(recipientId));
      await reload("guardian-invites");
      return null;
    });

  const unlink = (guardian: RecipientGuardian) =>
    run(async () => {
      await api.unlinkGuardian(guardian.id);
      await reload("guardians");
      return `${guardian.name} 보호자의 연결을 끊었습니다.`;
    });

  const cancelInvite = (invite: GuardianInviteListItem) =>
    run(
      async () => {
        await api.cancelGuardianInvite(invite.id);
        if (issued?.inviteId === invite.id) setIssued(null);
        await reload("guardian-invites");
        return "초대 코드를 취소했습니다.";
      },
      (error) => {
        if (!(error instanceof ApiError && error.code === "REGISTRATION_CODE_USED")) return messageOf(error);
        // 그 사이 보호자가 이 코드로 가입함. 두 목록을 새로 받습니다.
        void reload("guardian-invites");
        void reload("guardians");
        return "이미 가입에 쓴 코드라 취소할 수 없습니다. 연결을 막으려면 보호자 연결을 끊어 주세요.";
      },
    );

  return (
    <>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}

      <Card title="공유 알림">
        {editView.isPending ? (
          <ListState state="loading" />
        ) : isInaccessible(editView.error) ? (
          <Alert tone="warning">이 내용을 볼 수 없습니다</Alert>
        ) : alertEnabled === undefined ? (
          <ListState state="error" onRetry={() => void editView.refetch()} />
        ) : (
          <>
            <p className="flex items-center gap-2">
              <span>보호자 공유 알림</span>
              <Badge tone={alertEnabled ? "information" : "gray"}>{alertEnabled ? "켜짐" : "꺼짐"}</Badge>
            </p>
            <p className="text-meta text-fg-subtle">꺼 두면 이 대상자의 사건이 보호자 화면에 보이지 않고 알림도 가지 않습니다.</p>
            {alertEnabled && linked === false ? <Alert tone="warning">연결된 보호자가 없어 알림이 가지 않습니다.</Alert> : null}
            {!alertEnabled && linked === false ? <p className="text-meta text-fg-subtle">보호자 계정을 연결한 뒤 켤 수 있습니다.</p> : null}
            <div>
              <Button variant="secondary" size="medium" disabled={busy || (!alertEnabled && linked !== true)} onClick={() => void toggleAlert()}>
                {alertEnabled ? "공유 알림 끄기" : "공유 알림 켜기"}
              </Button>
            </div>
          </>
        )}
      </Card>

      <Card title="연결된 보호자">
        {guardians.isPending ? (
          <ListState state="loading" />
        ) : isInaccessible(guardians.error) ? (
          <Alert tone="warning">이 내용을 볼 수 없습니다</Alert>
        ) : !guardians.data ? (
          <ListState state="error" errorMessage="보호자 목록을 불러오지 못했습니다." onRetry={() => void guardians.refetch()} />
        ) : guardians.data.length === 0 ? (
          <ListState state="empty" emptyMessage="연결된 보호자가 없습니다." />
        ) : (
          <ul className="flex flex-col divide-y divide-divider" aria-label="연결된 보호자">
            {guardians.data.map((g) => (
              <li key={g.id} className="flex flex-wrap items-center gap-2 py-2">
                <div className="flex flex-1 flex-col">
                  <strong>{`${g.name} (${g.relationship})`}</strong>
                  <span className="text-meta text-fg-subtle">{`${formatKstDateTime(g.linkedAt)} 연결`}</span>
                </div>
                <Button variant="tertiary" size="small" disabled={busy} aria-label={`${g.name} 연결 끊기`} onClick={() => setConfirming({ kind: "unlink", guardian: g })}>
                  연결 끊기
                </Button>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card
        title="초대 코드"
        aside={
          <Button size="small" disabled={busy} onClick={() => void createInvite()}>
            초대 코드 만들기
          </Button>
        }
      >
        <p className="text-meta text-fg-subtle">보호자 한 명에게 코드 하나를 직접 전해 주세요. 한 번만 쓸 수 있습니다.</p>
        {issued ? (
          <Alert tone="success" title="초대 코드를 만들었습니다">
            <p className="text-big font-bold text-fg-strong">{issued.code}</p>
            <p>만료 시각: {formatKstDateTime(issued.expiresAt)}</p>
            <p>이 코드는 지금만 보입니다. 이 탭을 떠나면 다시 볼 수 없습니다.</p>
          </Alert>
        ) : null}
        {invites.isPending ? (
          <ListState state="loading" />
        ) : isInaccessible(invites.error) ? (
          <Alert tone="warning">이 내용을 볼 수 없습니다</Alert>
        ) : !invites.data ? (
          <ListState state="error" errorMessage="초대 코드 목록을 불러오지 못했습니다." onRetry={() => void invites.refetch()} />
        ) : invites.data.length === 0 ? (
          <ListState state="empty" emptyMessage="만든 초대 코드가 없습니다." />
        ) : (
          <ul className="flex flex-col divide-y divide-divider" aria-label="초대 코드 목록">
            {invites.data.map((invite) => (
              <li key={invite.id} className="flex flex-wrap items-center gap-2 py-2">
                <Badge tone={INVITE_STATUS[invite.status].tone}>{INVITE_STATUS[invite.status].label}</Badge>
                <span className="flex-1">{`${formatKstDateTime(invite.createdAt)} 만듦 · ${formatKstDateTime(invite.expiresAt)} 만료`}</span>
                {invite.status === "PENDING" ? (
                  <Button
                    variant="tertiary"
                    size="small"
                    disabled={busy}
                    aria-label={`${formatKstDateTime(invite.createdAt)}에 만든 코드 취소`}
                    onClick={() => setConfirming({ kind: "cancel", invite })}
                  >
                    코드 취소
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <ConfirmDialog
        open={confirming?.kind === "unlink"}
        title="보호자 연결을 끊을까요?"
        confirmLabel="연결 끊기"
        tone="danger"
        busy={busy}
        onConfirm={() => void (confirming?.kind === "unlink" && unlink(confirming.guardian))}
        onCancel={() => setConfirming(null)}
      >
        {confirming?.kind === "unlink" ? (
          <div className="flex flex-col gap-2">
            <p>{`대상: ${confirming.guardian.name} (${confirming.guardian.relationship}), 대상자 ${recipientName}`}</p>
            <p>결과: 이 보호자는 보고서와 알림을 볼 수 없게 됩니다.</p>
          </div>
        ) : null}
      </ConfirmDialog>
      <ConfirmDialog
        open={confirming?.kind === "cancel"}
        title="초대 코드를 취소할까요?"
        confirmLabel="코드 취소"
        cancelLabel="닫기"
        tone="danger"
        busy={busy}
        onConfirm={() => void (confirming?.kind === "cancel" && cancelInvite(confirming.invite))}
        onCancel={() => setConfirming(null)}
      >
        {confirming?.kind === "cancel" ? (
          <div className="flex flex-col gap-2">
            <p>{`대상: ${formatKstDateTime(confirming.invite.createdAt)}에 만든 코드, 대상자 ${recipientName}`}</p>
            <p>결과: 이 코드로는 보호자가 가입할 수 없게 됩니다.</p>
          </div>
        ) : null}
      </ConfirmDialog>
    </>
  );
}

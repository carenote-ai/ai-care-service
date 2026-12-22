import { Alert, Badge, Button, Card, ConfirmDialog, formatKstDateTime, type BadgeTone } from "@ai-care/ui";
import type { GuardianInviteCreateResponse, GuardianInviteListItem, GuardianInviteStatus, RecipientGuardian } from "@ai-care/contracts";
import { useCallback, useState } from "react";
import { ApiError } from "../../api/index.js";
import { PagedTable } from "../../features/incidents/PagedTable.js";
import { usePagedList } from "../../features/incidents/usePagedList.js";
import { summaryOf, type RecipientSummary } from "../../features/recipients/summary.js";
import { useServices } from "../../session/SessionProvider.js";

const INVITE_STATUS: Record<GuardianInviteStatus, { label: string; tone: BadgeTone }> = {
  PENDING: { label: "대기", tone: "information" },
  USED: { label: "사용됨", tone: "gray" },
  CANCELLED: { label: "취소됨", tone: "gray" },
  EXPIRED: { label: "만료", tone: "gray" },
};

/** 확인 창에 띄울 동작 */
type Confirming = { kind: "unlink"; guardian: RecipientGuardian } | { kind: "cancel"; invite: GuardianInviteListItem };
type Notice = { tone: "success" | "danger"; text: string };

const messageOf = (error: unknown) => (error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.");

export interface GuardiansTabProps {
  recipient: RecipientSummary;
  onChanged: (next: RecipientSummary) => void;
}

/**
 * `AD-042` 보호자 탭(명세 05장 9·11, 02 F-RCP-04, 이슈 #119): 공유 알림 켜기·끄기, 연결된 보호자와 연결 끊기, 초대 코드 만들기·목록·취소.
 * 초대 코드 원문은 만든 직후 이 탭의 상태에만 두고, 탭을 떠나면 다시 볼 수 없습니다(서버도 해시만 저장).
 */
export function GuardiansTab({ recipient, onChanged }: GuardiansTabProps) {
  const { api } = useServices();
  const recipientId = recipient.id;
  const guardians = usePagedList(useCallback((cursor: string | null) => api.listRecipientGuardians(recipientId, cursor), [api, recipientId]));
  const invites = usePagedList(useCallback((cursor: string | null) => api.listGuardianInvites(recipientId, cursor), [api, recipientId]));
  const [issued, setIssued] = useState<GuardianInviteCreateResponse | null>(null);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);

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

  // 공유 알림은 연결된 보호자 계정에만 갑니다(F-ESC-01 3번). 0명이면 켜기를 막고, 켜져 있으면 값은 두고 경고만 합니다(부록 B 362번 `[제안]`, 이슈 #478).
  const alertOn = recipient.isGuardianAlertEnabled;
  const linked = guardians.list.kind === "ready" ? guardians.list.items.length > 0 : null;
  const canTurnOn = linked === true;

  const toggleAlert = () =>
    run(async () => {
      const next = await api.updateRecipient(recipientId, { isGuardianAlertEnabled: !recipient.isGuardianAlertEnabled });
      // PATCH 응답도 상세 주소 등을 실으므로 요약만 넘깁니다.
      onChanged(summaryOf(next));
      return next.isGuardianAlertEnabled ? "공유 알림을 켰습니다." : "공유 알림을 껐습니다.";
    });

  const createInvite = () =>
    run(async () => {
      setIssued(await api.createGuardianInvite(recipientId));
      void invites.reload();
      return null;
    });

  const unlink = (guardian: RecipientGuardian) =>
    run(async () => {
      await api.unlinkGuardian(guardian.id);
      void guardians.reload();
      return `${guardian.name} 보호자의 연결을 끊었습니다.`;
    });

  const cancelInvite = (invite: GuardianInviteListItem) =>
    run(
      async () => {
        await api.cancelGuardianInvite(invite.id);
        if (issued?.inviteId === invite.id) setIssued(null);
        void invites.reload();
        return "초대 코드를 취소했습니다.";
      },
      (error) => {
        if (!(error instanceof ApiError && error.code === "REGISTRATION_CODE_USED")) return messageOf(error);
        // 그 사이 보호자가 이 코드로 가입함. 두 목록을 새로 받습니다.
        void invites.reload();
        void guardians.reload();
        return "이미 가입에 쓴 코드라 취소할 수 없습니다. 연결을 막으려면 보호자 연결을 끊어 주세요.";
      },
    );

  return (
    <>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}

      <Card
        title="공유 알림"
        titleAs="h2"
        aside={
          <Button variant="secondary" size="small" className="cn-act-gray" disabled={busy || (!alertOn && !canTurnOn)} onClick={() => void toggleAlert()}>
            {alertOn ? "공유 알림 끄기" : "공유 알림 켜기"}
          </Button>
        }
      >
        <p className="flex items-center gap-2">
          <span>보호자 공유 알림</span>
          <Badge tone={recipient.isGuardianAlertEnabled ? "information" : "gray"}>{recipient.isGuardianAlertEnabled ? "켜짐" : "꺼짐"}</Badge>
        </p>
        <p className="text-meta text-fg-subtle">꺼 두면 이 대상자의 사건이 보호자 화면에 보이지 않고 알림도 가지 않습니다.</p>
        {alertOn && linked === false ? <Alert tone="warning">연결된 보호자가 없어 알림이 가지 않습니다.</Alert> : null}
        {!alertOn && linked === false ? <p className="text-meta text-fg-subtle">보호자 계정을 연결한 뒤 켤 수 있습니다.</p> : null}
      </Card>

      <Card
        title="연결된 보호자"
        titleAs="h2"
        aside={
          <Button variant="secondary" size="small" className="cn-act-gray" onClick={() => void guardians.reload()}>
            새로 고침
          </Button>
        }
      >
        <PagedTable
          list={guardians.list}
          caption="연결된 보호자"
          columns={["이름", "관계", "연결 시각", "동작"]}
          emptyMessage="연결된 보호자가 없습니다."
          errorMessage="보호자 목록을 불러오지 못했습니다."
          onReload={() => void guardians.reload()}
          onMore={() => void guardians.loadMore()}
          renderRow={(g) => (
            <tr key={g.id}>
              <th scope="row">{g.name}</th>
              <td>{g.relationship}</td>
              <td>{formatKstDateTime(g.linkedAt)}</td>
              <td className="act">
                <Button variant="secondary" size="small" className="cn-act-danger" disabled={busy} aria-label={`${g.name} 연결 끊기`} onClick={() => setConfirming({ kind: "unlink", guardian: g })}>
                  연결 끊기
                </Button>
              </td>
            </tr>
          )}
        />
      </Card>

      <Card
        title="초대 코드"
        titleAs="h2"
        aside={
          <Button size="small" disabled={busy} onClick={() => void createInvite()}>
            초대 코드 만들기
          </Button>
        }
      >
        <p className="text-meta text-fg-subtle">보호자 한 명에게 코드 하나를 직접 전해 주세요. 한 번만 쓸 수 있습니다.</p>
        {issued ? (
          <Alert tone="success" title="초대 코드를 만들었습니다">
            <p className="cn-admin-code">{issued.code}</p>
            <p>만료 시각: {formatKstDateTime(issued.expiresAt)}</p>
            <p>이 코드는 지금만 보입니다. 이 탭을 떠나면 다시 볼 수 없습니다.</p>
          </Alert>
        ) : null}
        <PagedTable
          list={invites.list}
          caption="초대 코드 목록"
          columns={["상태", "만든 시각", "만료 시각", "동작"]}
          emptyMessage="만든 초대 코드가 없습니다."
          errorMessage="초대 코드 목록을 불러오지 못했습니다."
          onReload={() => void invites.reload()}
          onMore={() => void invites.loadMore()}
          renderRow={(invite) => (
            <tr key={invite.id}>
              <td>
                <Badge tone={INVITE_STATUS[invite.status].tone}>{INVITE_STATUS[invite.status].label}</Badge>
              </td>
              <td>{formatKstDateTime(invite.createdAt)}</td>
              <td>{formatKstDateTime(invite.expiresAt)}</td>
              <td className="act">
                {invite.status === "PENDING" ? (
                  <Button
                    variant="secondary"
                    size="small"
                    className="cn-act-danger"
                    disabled={busy}
                    aria-label={`${formatKstDateTime(invite.createdAt)}에 만든 코드 취소`}
                    onClick={() => setConfirming({ kind: "cancel", invite })}
                  >
                    코드 취소
                  </Button>
                ) : null}
              </td>
            </tr>
          )}
        />
      </Card>

      {/* 연결 끊기와 코드 취소는 대상과 결과를 보이는 확인 창을 거칩니다(05장 11). */}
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
            <p>
              대상: {confirming.guardian.name} ({confirming.guardian.relationship}), 대상자 {recipient.name}
            </p>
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
            <p>
              대상: {formatKstDateTime(confirming.invite.createdAt)}에 만든 코드, 대상자 {recipient.name}
            </p>
            <p>결과: 이 코드로는 보호자가 가입할 수 없게 됩니다.</p>
          </div>
        ) : null}
      </ConfirmDialog>
    </>
  );
}

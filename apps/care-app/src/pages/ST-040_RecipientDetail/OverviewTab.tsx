import type { DeviceListItem, RecipientStaffDetail } from "@ai-care/contracts";
import { Alert, Button, Card, ConfirmDialog, InfoRows, ListState, formatKstDateTime } from "@ai-care/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { ApiError } from "../../api/index.js";
import { useServices } from "../../session/SessionProvider.js";
import { ActivationChecklist } from "./ActivationChecklist.js";
import { useRecipientActivity, useRecipientDevices } from "../../features/recipient/queries.js";
import { LOCATION_LABEL, assigneeRole, durationText, postureItems } from "../../features/recipient/view.js";
import { ROUTES } from "../../routes.js";

/** 가장 최근에 움직임이 보인 기기 */
function lastMotion(devices: DeviceListItem[]) {
  return devices
    .filter((d) => d.health.lastMotionAt !== null)
    .sort((a, b) => Date.parse(b.health.lastMotionAt!) - Date.parse(a.health.lastMotionAt!))[0];
}

/**
 * 개요 탭: 끊긴 카메라 안내, 오늘 활동, 담당자. 이름·상태·전화는 탭 위에 있습니다.
 * `canAssign`(사회복지사)이면 담당자 카드에 "담당자 배정"(`SW-052`)을 둡니다(05장 ST-040 개요, 부록 B 356번 `[제안]`, #957).
 * 사회복지사에게는 "정보 수정"(`SW-051`, #1052)과 "운영 종료"(확인 창)도 둡니다. 감지 폰이 켜져 있으면 확인 창에 경고를 보입니다(02 F-RCP-02 3·6번, 보안 확인 전, #958).
 */
export function OverviewTab({ recipient, canAssign = false }: { recipient: RecipientStaffDetail; canAssign?: boolean }) {
  const navigate = useNavigate();
  const activity = useRecipientActivity(recipient.id);
  const devices = useRecipientDevices(recipient.id);
  const offline = (devices.data ?? []).filter((d) => d.status === "ACTIVE" && d.health.connection === "OFFLINE");
  const recent = lastMotion(devices.data ?? []);
  const room = [...(activity.data?.cameras ?? [])].sort((a, b) => b.activeMinutes - a.activeMinutes)[0];
  const online = (devices.data ?? []).filter((d) => d.status === "ACTIVE" && d.health.connection === "ONLINE").length;
  return (
    <>
      {recipient.status === "PREPARING" ? <ActivationChecklist recipient={recipient} /> : null}
      {offline.length > 0 ? (
        <Card>
          {offline.map((d) => (
            <p key={d.id} className="font-bold text-danger-fg">{`${LOCATION_LABEL[d.location]} 카메라가 끊겨 있습니다`}</p>
          ))}
          <p>기기 탭에서 상태를 확인해 주세요.</p>
        </Card>
      ) : null}
      <Card title="오늘 활동">
        {activity.isPending ? (
          <ListState state="loading" />
        ) : !activity.data ? (
          <ListState state="error" onRetry={() => void activity.refetch()} />
        ) : (
          <InfoRows
            label="오늘 활동 요약"
            rows={[
              { label: "최근 활동", value: recent ? `${formatKstDateTime(recent.health.lastMotionAt!)} · ${LOCATION_LABEL[recent.location]}` : "없음" },
              {
                label: "자세",
                value: postureItems(activity.data)
                  .filter((p) => p.strength > 0)
                  .map((p) => `${p.label} ${durationText(p.minutes)}`)
                  .join(" · "),
              },
              { label: "많이 있던 곳", value: room && room.activeMinutes > 0 ? `${room.label} ${durationText(room.activeMinutes)}` : "없음" },
            ]}
          />
        )}
      </Card>
      <Card title="담당자">
        <InfoRows label="담당자" rows={recipient.assignees.map((a) => ({ label: assigneeRole(a), value: a.name }))} />
        {canAssign ? (
          <Button variant="secondary" size="medium" onClick={() => navigate(ROUTES.staffAssignment(recipient.id))}>
            담당자 배정
          </Button>
        ) : null}
      </Card>
      {canAssign ? (
        <Button variant="secondary" size="medium" onClick={() => navigate(ROUTES.editManagedRecipient(recipient.id))}>
          정보 수정
        </Button>
      ) : null}
      {canAssign && recipient.status !== "INACTIVE" ? <EndOperation recipientId={recipient.id} recipientName={recipient.name} onlineDeviceCount={online} /> : null}
    </>
  );
}

function endErrorText(error: unknown): string {
  if (error instanceof ApiError && error.code === "RECIPIENT_HAS_ACTIVE_INCIDENT") return "진행 중인 사건이 있어 운영을 종료할 수 없습니다. 사건을 마친 뒤 다시 해 주세요.";
  return error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.";
}

/** 사회복지사의 "운영 종료"(`PATCH /recipients/{id}` `status: INACTIVE`). 진행 중 사건 검사는 서버가 관리자와 같게 합니다. */
function EndOperation({ recipientId, recipientName, onlineDeviceCount }: { recipientId: string; recipientName: string; onlineDeviceCount: number }) {
  const { api } = useServices();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function end() {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    try {
      await api.updateRecipient(recipientId, { status: "INACTIVE" });
      void queryClient.invalidateQueries({ queryKey: ["recipients"] });
    } catch (error) {
      setProblem(endErrorText(error));
    } finally {
      setBusy(false);
      setOpen(false);
    }
  }

  return (
    <>
      {problem ? <Alert tone="danger">{problem}</Alert> : null}
      <Button variant="tertiary" size="medium" onClick={() => setOpen(true)}>
        운영 종료
      </Button>
      <ConfirmDialog open={open} title="운영을 종료할까요?" confirmLabel="운영 종료" tone="danger" busy={busy} onConfirm={() => void end()} onCancel={() => setOpen(false)}>
        <div className="flex flex-col gap-2">
          <p>{`대상: ${recipientName} 님`}</p>
          <p>결과: 이 대상자의 감지와 알림이 멈춥니다. 다시 시작은 관리자가 합니다.</p>
          {onlineDeviceCount > 0 ? <Alert tone="warning">감지 폰이 켜져 있습니다. 바꾸면 이 대상자의 낙상 기록을 받지 않습니다.</Alert> : null}
        </div>
      </ConfirmDialog>
    </>
  );
}

import type { DeviceListItem, RecipientStaffDetail } from "@ai-care/contracts";
import { Button, Card, InfoRows, ListState, formatKstDateTime } from "@ai-care/ui";
import { useNavigate } from "react-router-dom";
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
 */
export function OverviewTab({ recipient, canAssign = false }: { recipient: RecipientStaffDetail; canAssign?: boolean }) {
  const navigate = useNavigate();
  const activity = useRecipientActivity(recipient.id);
  const devices = useRecipientDevices(recipient.id);
  const offline = (devices.data ?? []).filter((d) => d.status === "ACTIVE" && d.health.connection === "OFFLINE");
  const recent = lastMotion(devices.data ?? []);
  const room = [...(activity.data?.cameras ?? [])].sort((a, b) => b.activeMinutes - a.activeMinutes)[0];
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
    </>
  );
}

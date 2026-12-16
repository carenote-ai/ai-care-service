import { Badge, Button, Card, InfoRows, ListState, formatKstDateTime } from "@ai-care/ui";
import type { DeviceListItem } from "@ai-care/contracts";
import { useState } from "react";
import { OFFLINE_REASON_LABEL, WARNING_LABEL, batteryText } from "../../features/recipient/device.js";
import { useRecipientDevices } from "../../features/recipient/queries.js";
import { LOCATION_LABEL } from "../../features/recipient/view.js";
import { DeviceAddDialog } from "./DeviceAddDialog.js";

function connectionBadge({ status, health }: DeviceListItem) {
  if (status === "REVOKED") return <Badge tone="gray">폐기됨</Badge>;
  return health.connection === "ONLINE" ? <Badge tone="success">온라인</Badge> : <Badge tone="warning">주의</Badge>;
}

/** 폐기한 기기는 더 쓰지 않으므로 상태 값과 경고를 보여 주지 않습니다. */
function DeviceCard({ device }: { device: DeviceListItem }) {
  const { health } = device;
  const isActive = device.status === "ACTIVE";
  const isOffline = health.connection === "OFFLINE";
  return (
    <Card title={`${LOCATION_LABEL[device.location]} · ${device.label}`} aside={connectionBadge(device)}>
      {isActive ? (
        <>
          {health.warnings.length > 0 ? (
            <ul className="flex flex-wrap gap-1" aria-label="경고">
              {health.warnings.map((kind) => (
                <li key={kind}>
                  <Badge tone="danger">{WARNING_LABEL[kind]}</Badge>
                </li>
              ))}
            </ul>
          ) : null}
          <InfoRows
            label="기기 상태"
            rows={[
              ...(health.offlineReason ? [{ label: "상태", value: OFFLINE_REASON_LABEL[health.offlineReason] }] : []),
              { label: "마지막 수신", value: health.lastHeartbeatAt ? formatKstDateTime(health.lastHeartbeatAt) : "없음" },
              { label: isOffline ? "마지막 신호 때 배터리" : "배터리", value: batteryText(health) },
              { label: "기기 온도", value: health.lastTemperatureC === null ? "없음" : `${health.lastTemperatureC}℃` },
            ]}
          />
        </>
      ) : null}
    </Card>
  );
}

/** `ST-040` 기기 탭(명세 05장). "기기 추가"는 생활지원사에게만 보입니다(배정 확인은 서버가 합니다). */
export function DeviceTab({ recipientId, canAdd }: { recipientId: string; canAdd: boolean }) {
  const devices = useRecipientDevices(recipientId);
  const [adding, setAdding] = useState(false);
  if (devices.isPending) return <ListState state="loading" />;
  if (!devices.data) return <ListState state="error" onRetry={() => void devices.refetch()} />;
  return (
    <>
      {devices.data.length === 0 ? <ListState state="empty" emptyMessage="등록된 기기가 없습니다." /> : null}
      {devices.data.map((device) => (
        <DeviceCard key={device.id} device={device} />
      ))}
      {canAdd ? (
        <Button block onClick={() => setAdding(true)}>
          기기 추가
        </Button>
      ) : null}
      {adding ? <DeviceAddDialog recipientId={recipientId} onClose={() => setAdding(false)} /> : null}
    </>
  );
}

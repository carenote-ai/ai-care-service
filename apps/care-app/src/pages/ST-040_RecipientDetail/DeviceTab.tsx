import { Alert, Badge, Button, Card, ChoiceChips, ConfirmDialog, InfoRows, ListState, TextInput, formatKstDateTime } from "@ai-care/ui";
import type { CameraLocation, DeviceListItem } from "@ai-care/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { ApiError, isForbidden, isInaccessible } from "../../api/index.js";
import { OFFLINE_REASON_LABEL, WARNING_LABEL, batteryText } from "../../features/recipient/device.js";
import { useRecipientDevices } from "../../features/recipient/queries.js";
import { LOCATION_LABEL } from "../../features/recipient/view.js";
import { useServices } from "../../session/SessionProvider.js";
import { DeviceAddDialog } from "./DeviceAddDialog.js";
import { RecipientPhoneSection } from "./RecipientPhoneSection.js";

/** 표시 이름 글자 수. contracts `DeviceLabel`의 최대값과 같습니다. */
const DEVICE_LABEL_MAX = 30;
const LOCATION_OPTIONS = (Object.keys(LOCATION_LABEL) as CameraLocation[]).map((value) => ({ value, label: LOCATION_LABEL[value] }));

function connectionBadge({ status, health }: DeviceListItem) {
  if (status === "REVOKED") return <Badge tone="gray">폐기됨</Badge>;
  return health.connection === "ONLINE" ? <Badge tone="success">온라인</Badge> : <Badge tone="warning">주의</Badge>;
}

function errorText(error: unknown): string {
  if (isForbidden(error)) return "담당 대상자의 기기만 고칠 수 있습니다.";
  if (error instanceof ApiError && error.status === 404) return "이미 폐기한 기기입니다. 화면을 새로 불러와 주세요.";
  return error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.";
}

/** 폐기한 기기는 더 쓰지 않으므로 상태 값과 경고를 보여 주지 않습니다. `actions`는 생활지원사의 "이름 수정"·"폐기"입니다. */
function DeviceCard({ device, actions }: { device: DeviceListItem; actions?: ReactNode }) {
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
          {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
        </>
      ) : null}
    </Card>
  );
}

type Editing = { kind: "rename"; device: DeviceListItem; location: CameraLocation; label: string } | { kind: "revoke"; device: DeviceListItem };

/**
 * `ST-040` 기기 탭(명세 05장). 생활지원사에게만(배정 확인은 서버가 합니다):
 * "기기 추가", 기기마다 "이름 수정"(위치 라벨·표시 이름)과 "폐기"(확인 창), 아래쪽 "대상자 폰" 구역(F-DEV-05·F-AUTH-11, 부록 B 356번, 보안 확인 전, #958).
 * 데모 모드 허용은 관리자만 바꾸므로 여기에는 없습니다.
 * 사회복지사에게는 등록 주체를 알리는 안내 한 줄만 보입니다(#1097, 부록 B 375번).
 */
export function DeviceTab({ recipientId, canManage }: { recipientId: string; canManage: boolean }) {
  const { api } = useServices();
  const queryClient = useQueryClient();
  const devices = useRecipientDevices(recipientId);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ tone: "success" | "danger"; text: string } | null>(null);

  async function save() {
    if (!editing || busy) return;
    setBusy(true);
    setNotice(null);
    try {
      if (editing.kind === "rename") {
        await api.updateDevice(editing.device.id, { location: editing.location, label: editing.label.trim() });
        setNotice({ tone: "success", text: "기기 이름을 고쳤습니다." });
      } else {
        await api.revokeDevice(editing.device.id);
        setNotice({ tone: "success", text: "기기를 폐기했습니다. 이 폰은 다시 등록해야 감지를 할 수 있습니다." });
      }
      // 개요의 끊김 안내와 체크리스트도 기기 목록을 쓰므로 대상자 쿼리를 모두 다시 읽습니다.
      void queryClient.invalidateQueries({ queryKey: ["recipients"] });
    } catch (error) {
      setNotice({ tone: "danger", text: errorText(error) });
    } finally {
      setBusy(false);
      setEditing(null);
    }
  }

  if (devices.isPending) return <ListState state="loading" />;
  if (isInaccessible(devices.error)) return <Alert tone="warning">이 내용을 볼 수 없습니다</Alert>;
  if (!devices.data) return <ListState state="error" onRetry={() => void devices.refetch()} />;
  const name = (d: DeviceListItem) => `${LOCATION_LABEL[d.location]} · ${d.label}`;
  const renameLabel = editing?.kind === "rename" ? editing.label.trim() : "";
  return (
    <>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      {devices.data.length === 0 ? <ListState state="empty" emptyMessage="등록된 기기가 없습니다." /> : null}
      {devices.data.map((device) => (
        <DeviceCard
          key={device.id}
          device={device}
          actions={
            canManage ? (
              <>
                <Button
                  variant="secondary"
                  size="small"
                  aria-label={`${name(device)} 이름 수정`}
                  onClick={() => setEditing({ kind: "rename", device, location: device.location, label: device.label })}
                >
                  이름 수정
                </Button>
                <Button variant="tertiary" size="small" aria-label={`${name(device)} 폐기`} onClick={() => setEditing({ kind: "revoke", device })}>
                  폐기
                </Button>
              </>
            ) : undefined
          }
        />
      ))}
      {canManage ? null : <p className="text-meta text-fg-subtle">기기와 대상자 폰은 1차 생활지원사가 등록합니다.</p>}
      {canManage ? (
        <Button block onClick={() => setAdding(true)}>
          기기 추가
        </Button>
      ) : null}
      {adding ? <DeviceAddDialog recipientId={recipientId} onClose={() => setAdding(false)} /> : null}
      {canManage ? <RecipientPhoneSection recipientId={recipientId} /> : null}

      <ConfirmDialog
        open={editing?.kind === "rename"}
        title="기기 이름 수정"
        confirmLabel="저장"
        busy={busy}
        confirmDisabled={renameLabel.length === 0}
        onConfirm={() => void save()}
        onCancel={() => setEditing(null)}
      >
        {editing?.kind === "rename" ? (
          <div className="flex flex-col gap-4">
            <ChoiceChips<CameraLocation>
              label="위치"
              options={LOCATION_OPTIONS}
              value={editing.location}
              onChange={(location) => setEditing({ ...editing, location })}
            />
            <TextInput
              label="표시 이름"
              value={editing.label}
              maxLength={DEVICE_LABEL_MAX}
              onChange={(event) => setEditing({ ...editing, label: event.target.value })}
            />
          </div>
        ) : null}
      </ConfirmDialog>
      <ConfirmDialog
        open={editing?.kind === "revoke"}
        title="기기를 폐기할까요?"
        confirmLabel="폐기"
        tone="danger"
        busy={busy}
        onConfirm={() => void save()}
        onCancel={() => setEditing(null)}
      >
        {editing?.kind === "revoke" ? (
          <div className="flex flex-col gap-2">
            <p>대상: {name(editing.device)}</p>
            <p>결과: 이 폰은 감지를 멈추고, 다시 쓰려면 "기기 추가"로 새로 등록해야 합니다.</p>
          </div>
        ) : null}
      </ConfirmDialog>
    </>
  );
}

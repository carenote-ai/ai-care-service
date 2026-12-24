import { Alert, Badge, Button, Card, ChoiceChips, ConfirmDialog, formatKstDateTime, ListState, Modal, TextInput } from "@ai-care/ui";
import type { CameraLocation, DeviceListItem } from "@ai-care/contracts";
import { useCallback, useEffect, useState } from "react";
import { ApiError, isForbidden } from "../../api/index.js";
import { DEVICE_LABEL_MAX, DEVICE_STATUS, LOCATION_LABEL, LOCATION_OPTIONS } from "../../features/devices/labels.js";
import { useServices } from "../../session/SessionProvider.js";

type Load = { kind: "loading" } | { kind: "error" } | { kind: "ready"; devices: DeviceListItem[] };

interface Editing {
  device: DeviceListItem;
  location: CameraLocation;
  label: string;
}

type Notice = { tone: "success" | "warning"; text: string };

const deviceName = (d: DeviceListItem) => `${LOCATION_LABEL[d.location]} · ${d.label}`;

export interface DevicesTabProps {
  recipientId: string;
  /** "기기 추가"를 눌렀을 때. `AD-043` 기기 등록 QR 창을 엽니다. */
  onAddDevice: () => void;
}

/**
 * `AD-042` 기기 탭(명세 05장 9, 02 F-DEV-01, 이슈 #94).
 * 이 대상자에 등록된 기기(위치 라벨, 표시 이름, 상태)를 보이고, 위치 라벨·표시 이름을 고치고, "기기 추가"로 등록 QR 창을 엽니다.
 * 온라인 여부·경고 칸은 #121이 `AD-050`에 만들었습니다.
 * 토큰 폐기(F-DEV-05, #1158)는 `AD-050`과 같은 확인 창·문구를 씁니다. 폐기해도 기기 줄은 남으므로(사건·감사 로그가 가리킴),
 * 폐기한 기기는 접어 두고 쓰는 기기만 먼저 보입니다.
 */
export function DevicesTab({ recipientId, onAddDevice }: DevicesTabProps) {
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [editing, setEditing] = useState<Editing | null>(null);
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [target, setTarget] = useState<DeviceListItem | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const [showRevoked, setShowRevoked] = useState(false);

  const loadDevices = useCallback(async () => {
    setLoad({ kind: "loading" });
    try {
      setLoad({ kind: "ready", devices: await api.listRecipientDevices(recipientId) });
    } catch {
      setLoad({ kind: "error" });
    }
  }, [api, recipientId]);

  useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  function openEdit(device: DeviceListItem) {
    setNotice(null);
    setEditError(null);
    setEditing({ device, location: device.location, label: device.label });
  }

  function closeEdit() {
    if (saving) return;
    setEditing(null);
    setEditError(null);
  }

  const editLabel = editing?.label.trim() ?? "";
  const editChanged = editing !== null && (editing.location !== editing.device.location || editLabel !== editing.device.label);

  async function saveEdit() {
    if (!editing || saving || editLabel === "" || !editChanged) return;
    setSaving(true);
    setEditError(null);
    try {
      const next = await api.updateDevice(editing.device.id, {
        ...(editing.location !== editing.device.location ? { location: editing.location } : {}),
        ...(editLabel !== editing.device.label ? { label: editLabel } : {}),
      });
      setLoad((current) => (current.kind === "ready" ? { ...current, devices: current.devices.map((d) => (d.id === next.id ? next : d)) } : current));
      setNotice({ tone: "success", text: `${deviceName(next)} 기기를 고쳤습니다.` });
      setEditing(null);
    } catch (error) {
      if (isForbidden(error)) setEditError("이 기기를 고칠 권한이 없습니다.");
      else if (error instanceof ApiError && error.status === 404) setEditError("없는 기기입니다. 목록을 새로 불러와 주세요.");
      else setEditError(error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
    } finally {
      setSaving(false);
    }
  }

  function openRevoke(device: DeviceListItem) {
    setNotice(null);
    setRevokeError(null);
    setTarget(device);
  }

  function closeRevoke() {
    if (revoking) return;
    setTarget(null);
    setRevokeError(null);
  }

  async function revoke() {
    if (!target || revoking) return;
    setRevoking(true);
    setRevokeError(null);
    try {
      const result = await api.revokeDevice(target.id);
      // 목록을 다시 받지 않고 그 줄만 바꿉니다.
      setLoad((current) =>
        current.kind === "ready"
          ? { ...current, devices: current.devices.map((d) => (d.id === result.id ? { ...d, status: result.status, revokedAt: result.revokedAt } : d)) }
          : current,
      );
      setNotice({ tone: "success", text: `${deviceName(target)} 기기의 토큰을 폐기했습니다. 이 기기는 다시 등록해야 합니다.` });
      setTarget(null);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        setTarget(null);
        setNotice({ tone: "warning", text: "없는 기기입니다. 목록을 새로 불러옵니다." });
        void loadDevices();
      } else if (isForbidden(error)) {
        setRevokeError("이 기기의 토큰을 폐기할 권한이 없습니다.");
      } else {
        setRevokeError(error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
      }
    } finally {
      setRevoking(false);
    }
  }

  const devices = load.kind === "ready" ? load.devices : [];
  const inUse = devices.filter((d) => d.status !== "REVOKED");
  const revoked = devices.filter((d) => d.status === "REVOKED");

  function deviceTable(rows: DeviceListItem[], caption: string) {
    return (
      <div className="cn-admin-scroll">
        <table className="cn-admin-table">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr>
              <th scope="col">표시 이름</th>
              <th scope="col">위치 라벨</th>
              <th scope="col">상태</th>
              <th scope="col">등록 시각</th>
              <th scope="col" className="act">
                <span className="sr-only">처리</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => (
              <tr key={d.id}>
                <th scope="row">{d.label}</th>
                <td>{LOCATION_LABEL[d.location]}</td>
                <td>
                  <Badge tone={DEVICE_STATUS[d.status].tone}>{DEVICE_STATUS[d.status].label}</Badge>
                  {d.revokedAt ? <span className="mt-1 block text-meta text-fg-subtle">{formatKstDateTime(d.revokedAt)}</span> : null}
                </td>
                <td>{formatKstDateTime(d.registeredAt)}</td>
                <td className="act">
                  {d.status === "ACTIVE" ? (
                    <span className="inline-flex gap-2">
                      <Button variant="secondary" size="small" className="cn-act-gray" aria-label={`${d.label} 수정`} onClick={() => openEdit(d)}>
                        수정
                      </Button>
                      <Button variant="secondary" size="small" className="cn-act-danger" aria-label={`${d.label} 토큰 폐기`} onClick={() => openRevoke(d)}>
                        토큰 폐기
                      </Button>
                    </span>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <Card
      title="기기"
      titleAs="h2"
      aside={
        // 기기가 없으면 빈 안내 안의 버튼(명세 05장 11) 하나만 보입니다. 같은 버튼을 두 번 두지 않습니다.
        load.kind === "ready" && inUse.length === 0 ? null : (
          <Button size="small" onClick={onAddDevice}>
            기기 추가
          </Button>
        )
      }
    >
      <p className="text-meta text-fg-subtle">기기마다 등록 QR을 따로 만듭니다. 폐기한 기기는 아래에 접어 둡니다.</p>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      {load.kind === "loading" ? <ListState state="loading" /> : null}
      {load.kind === "error" ? <ListState state="error" errorMessage="기기 목록을 불러오지 못했습니다." onRetry={() => void loadDevices()} /> : null}
      {load.kind === "ready" && inUse.length === 0 ? (
        <ListState
          state="empty"
          emptyMessage="등록된 기기가 없습니다."
          emptyAction={
            <Button size="medium" onClick={onAddDevice}>
              기기 추가
            </Button>
          }
        />
      ) : null}
      {inUse.length > 0 ? deviceTable(inUse, "등록된 기기") : null}
      {revoked.length > 0 ? (
        <>
          <Button variant="secondary" size="small" className="cn-act-gray self-start" aria-expanded={showRevoked} onClick={() => setShowRevoked((open) => !open)}>
            {showRevoked ? "폐기한 기기 접기" : `폐기한 기기 ${revoked.length}대 보기`}
          </Button>
          {showRevoked ? deviceTable(revoked, "폐기한 기기") : null}
        </>
      ) : null}

      <Modal
        open={editing !== null}
        onClose={closeEdit}
        title="기기 수정"
        size="md"
        actions={
          <>
            <Button variant="secondary" size="medium" onClick={closeEdit} disabled={saving}>
              취소
            </Button>
            <Button size="medium" onClick={() => void saveEdit()} disabled={saving || editLabel === "" || !editChanged}>
              {saving ? "저장하는 중" : "저장"}
            </Button>
          </>
        }
      >
        {editing ? (
          <div className="flex flex-col gap-4">
            {editError ? <Alert tone="danger">{editError}</Alert> : null}
            <ChoiceChips<CameraLocation>
              label="위치 라벨"
              options={LOCATION_OPTIONS}
              value={editing.location}
              onChange={(location) => setEditing({ ...editing, location })}
              disabled={saving}
            />
            <TextInput
              label="표시 이름"
              value={editing.label}
              maxLength={DEVICE_LABEL_MAX}
              onChange={(e) => setEditing({ ...editing, label: e.target.value })}
              disabled={saving}
              error={editLabel === "" ? "표시 이름을 입력해 주세요." : undefined}
            />
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog open={target !== null} title="토큰 폐기" confirmLabel="토큰 폐기" tone="danger" onConfirm={() => void revoke()} onCancel={closeRevoke} busy={revoking}>
        {target ? (
          <div className="flex flex-col gap-2">
            <p className="font-bold text-fg-strong">{deviceName(target)}</p>
            <p>이 기기는 다시 등록해야 합니다. 폐기하면 이 기기의 요청이 바로 거부되고, 되돌릴 수 없습니다.</p>
            {revokeError ? <Alert tone="danger">{revokeError}</Alert> : null}
          </div>
        ) : null}
      </ConfirmDialog>
    </Card>
  );
}

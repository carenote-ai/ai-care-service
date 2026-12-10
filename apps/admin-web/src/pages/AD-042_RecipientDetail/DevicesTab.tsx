import { Alert, Badge, Button, Card, ChoiceChips, formatKstDateTime, ListState, Modal, TextInput } from "@ai-care/ui";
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

export interface DevicesTabProps {
  recipientId: string;
  /** "기기 추가"를 눌렀을 때. `AD-043` 기기 등록 QR 창을 엽니다. */
  onAddDevice: () => void;
}

/**
 * `AD-042` 기기 탭(명세 05장 9, 02 F-DEV-01, 이슈 #94).
 * 이 대상자에 등록된 기기(위치 라벨, 표시 이름, 상태)를 보이고, 위치 라벨·표시 이름을 고치고, "기기 추가"로 등록 QR 창을 엽니다.
 * 온라인 여부·경고 칸은 #121이, 토큰 폐기는 `AD-050` 기기 목록이 맡습니다.
 */
export function DevicesTab({ recipientId, onAddDevice }: DevicesTabProps) {
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [editing, setEditing] = useState<Editing | null>(null);
  const [saving, setSaving] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [savedName, setSavedName] = useState<string | null>(null);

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
    setSavedName(null);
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
      setSavedName(`${LOCATION_LABEL[next.location]} · ${next.label}`);
      setEditing(null);
    } catch (error) {
      if (isForbidden(error)) setEditError("이 기기를 고칠 권한이 없습니다.");
      else if (error instanceof ApiError && error.status === 404) setEditError("없는 기기입니다. 목록을 새로 불러와 주세요.");
      else setEditError(error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card
      title="기기"
      titleAs="h2"
      aside={
        <Button size="small" onClick={onAddDevice}>
          기기 추가
        </Button>
      }
    >
      <p className="text-meta text-fg-subtle">기기마다 등록 QR을 따로 만듭니다. 토큰 폐기는 기기 목록 화면에서 합니다.</p>
      {savedName ? <Alert tone="success">{savedName} 기기를 고쳤습니다.</Alert> : null}
      {load.kind === "loading" ? <ListState state="loading" /> : null}
      {load.kind === "error" ? <ListState state="error" errorMessage="기기 목록을 불러오지 못했습니다." onRetry={() => void loadDevices()} /> : null}
      {load.kind === "ready" && load.devices.length === 0 ? (
        <ListState
          state="empty"
          emptyMessage="등록된 기기가 없습니다."
          emptyAction={
            <Button variant="secondary" size="medium" onClick={onAddDevice}>
              기기 추가
            </Button>
          }
        />
      ) : null}
      {load.kind === "ready" && load.devices.length > 0 ? (
        <table className="w-full text-left">
          <caption className="sr-only">등록된 기기</caption>
          <thead className="border-b border-border text-meta text-fg-subtle">
            <tr>
              <th scope="col" className="py-2 pr-4">표시 이름</th>
              <th scope="col" className="py-2 pr-4">위치 라벨</th>
              <th scope="col" className="py-2 pr-4">상태</th>
              <th scope="col" className="py-2 pr-4">등록 시각</th>
              <th scope="col" className="py-2">
                <span className="sr-only">수정</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {load.devices.map((d) => (
              <tr key={d.id} className="border-b border-divider">
                <th scope="row" className="py-2 pr-4 font-bold">{d.label}</th>
                <td className="py-2 pr-4">{LOCATION_LABEL[d.location]}</td>
                <td className="py-2 pr-4">
                  <Badge tone={DEVICE_STATUS[d.status].tone}>{DEVICE_STATUS[d.status].label}</Badge>
                </td>
                <td className="py-2 pr-4">{formatKstDateTime(d.registeredAt)}</td>
                <td className="py-2">
                  {d.status === "ACTIVE" ? (
                    <Button variant="tertiary" size="small" aria-label={`${d.label} 수정`} onClick={() => openEdit(d)}>
                      수정
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      <Modal
        open={editing !== null}
        onClose={closeEdit}
        title="기기 수정"
        size="md"
        actions={
          <>
            <Button variant="tertiary" size="medium" onClick={closeEdit} disabled={saving}>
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
    </Card>
  );
}

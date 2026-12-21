import { Alert, Badge, Button, Card, ConfirmDialog, ForbiddenNotice, formatKstDateTime, ListState } from "@ai-care/ui";
import type { AdminDeviceListItem } from "@ai-care/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, isForbidden } from "../../api/index.js";
import { batteryText, fpsText, NO_VALUE, temperatureText, warningLabels } from "../../features/devices/health.js";
import { DEVICE_CONNECTION, DEVICE_OFFLINE_REASON, DEVICE_STATUS, LOCATION_LABEL } from "../../features/devices/labels.js";
import { useServices } from "../../session/SessionProvider.js";

type ListLoad =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "forbidden" }
  | { kind: "ready"; items: AdminDeviceListItem[]; nextCursor: string | null; loadingMore: boolean; moreError: boolean };

type Notice = { tone: "success" | "warning"; text: string };

const deviceName = (d: AdminDeviceListItem) => `${d.recipientName} ${LOCATION_LABEL[d.location]} · ${d.label}`;

/** 온라인 여부 칸. 끊긴 기기는 "주의"와 끊김 이유(끊김·카메라 오류·인증 실패), 끊김 시작 시각을 함께 보여 줍니다. */
function ConnectionCell({ health }: { health: AdminDeviceListItem["health"] }) {
  const connection = DEVICE_CONNECTION[health.connection];
  return (
    <div className="flex flex-col gap-1">
      <span>
        <Badge tone={connection.tone}>{connection.label}</Badge>
        {health.offlineReason ? <span className="ml-2 font-bold">{DEVICE_OFFLINE_REASON[health.offlineReason]}</span> : null}
      </span>
      {health.offlineSince ? <span className="text-meta text-fg-subtle">{formatKstDateTime(health.offlineSince)}부터</span> : null}
    </div>
  );
}

/**
 * `AD-050` 기기 목록(명세 05장 9, 02 F-DEV-04·05, 이슈 #94·#121).
 * #94가 표의 틀(대상자, 위치, 토큰 상태, 등록 시각)과 "토큰 폐기"를, #121이 온라인 여부·마지막 수신·배터리·온도·앱 버전·추론 fps 칸과
 * 경고 표시를 만들었습니다. "데모 모드 허용" 칸과 켜기·끄기는 #162가 더했습니다(03 F-DET-08).
 * 온라인 여부와 경고는 서버 판정(`health`)을 그대로 보여 주고 화면에서 다시 계산하지 않습니다. 끊긴 기기의 배터리는
 * 마지막 신호 때의 값이라 "마지막 신호"를 붙입니다(F-DEV-04 끊김 시각).
 * 폐기는 되돌릴 수 없어 확인 창("이 기기는 다시 등록해야 합니다", 명세 05장 11)을 거칩니다.
 * 데모 모드 허용을 켜면 그 기기의 실제 감지도 테스트로 표시되므로(F-DET-08) 켤 때만 확인 창을 거칩니다. 끄기는 바로 보냅니다.
 */
export function DeviceList() {
  const { api } = useServices();
  const [list, setList] = useState<ListLoad>({ kind: "loading" });
  const [target, setTarget] = useState<AdminDeviceListItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [demoTarget, setDemoTarget] = useState<AdminDeviceListItem | null>(null);
  const [demoBusyId, setDemoBusyId] = useState<string | null>(null);
  const [demoError, setDemoError] = useState<string | null>(null);
  // 늦게 온 목록 응답이 새 목록을 덮지 않게 합니다.
  const generation = useRef(0);

  const loadFirst = useCallback(async () => {
    const gen = ++generation.current;
    setList({ kind: "loading" });
    try {
      const page = await api.listDevices();
      if (gen !== generation.current) return;
      setList({ kind: "ready", items: page.items, nextCursor: page.nextCursor, loadingMore: false, moreError: false });
    } catch (error) {
      if (gen !== generation.current) return;
      setList(isForbidden(error) ? { kind: "forbidden" } : { kind: "error" });
    }
  }, [api]);

  useEffect(() => {
    void loadFirst();
  }, [loadFirst]);

  async function loadMore() {
    if (list.kind !== "ready" || !list.nextCursor || list.loadingMore) return;
    const gen = generation.current;
    const cursor = list.nextCursor;
    setList((latest) => (latest.kind === "ready" ? { ...latest, loadingMore: true, moreError: false } : latest));
    try {
      const page = await api.listDevices(cursor);
      if (gen !== generation.current) return;
      setList((latest) => {
        if (latest.kind !== "ready") return latest;
        const known = new Set(latest.items.map((d) => d.id));
        return { ...latest, items: [...latest.items, ...page.items.filter((d) => !known.has(d.id))], nextCursor: page.nextCursor, loadingMore: false, moreError: false };
      });
    } catch {
      if (gen !== generation.current) return;
      setList((latest) => (latest.kind === "ready" ? { ...latest, loadingMore: false, moreError: true } : latest));
    }
  }

  function openRevoke(device: AdminDeviceListItem) {
    setNotice(null);
    setDialogError(null);
    setTarget(device);
  }

  function closeDialog() {
    if (busy) return;
    setTarget(null);
    setDialogError(null);
  }

  async function revoke() {
    if (!target || busy) return;
    setBusy(true);
    setDialogError(null);
    try {
      const result = await api.revokeDevice(target.id);
      // 폐기한 줄은 목록을 다시 받지 않고 그 자리에서 바꿉니다. 늦게 온 "더 보기" 응답이 되돌리지 않습니다(이미 있는 줄은 덮지 않음).
      setList((current) =>
        current.kind === "ready"
          ? { ...current, items: current.items.map((d) => (d.id === result.id ? { ...d, status: result.status, revokedAt: result.revokedAt } : d)) }
          : current,
      );
      setNotice({ tone: "success", text: `${deviceName(target)} 기기의 토큰을 폐기했습니다. 이 기기는 다시 등록해야 합니다.` });
      setTarget(null);
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        setTarget(null);
        setNotice({ tone: "warning", text: "없는 기기입니다. 목록을 새로 불러옵니다." });
        void loadFirst();
      } else if (isForbidden(error)) {
        setDialogError("이 기기의 토큰을 폐기할 권한이 없습니다.");
      } else {
        setDialogError(error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
      }
    } finally {
      setBusy(false);
    }
  }

  /** 데모 모드 허용을 바꿉니다. 바뀐 줄은 응답으로 그 자리에서 바꿉니다. */
  async function setDemoMode(device: AdminDeviceListItem, isDemoModeAllowed: boolean) {
    if (demoBusyId) return;
    setDemoBusyId(device.id);
    setDemoError(null);
    if (!isDemoModeAllowed) setNotice(null);
    try {
      const result = await api.updateDevice(device.id, { isDemoModeAllowed });
      setList((current) =>
        current.kind === "ready"
          ? { ...current, items: current.items.map((d) => (d.id === result.id ? { ...d, isDemoModeAllowed: result.isDemoModeAllowed } : d)) }
          : current,
      );
      setNotice({
        tone: "success",
        text: result.isDemoModeAllowed
          ? `${deviceName(device)} 기기의 데모 모드를 허용했습니다. 감지 기기는 다음 설정 받기 뒤부터 데모 모드를 열 수 있습니다.`
          : `${deviceName(device)} 기기의 데모 모드 허용을 껐습니다. 이제 이 기기의 사건은 테스트로 표시되지 않습니다. 감지 앱은 다음 설정 받기 때까지 데모 영상을 이어 넣을 수 있으니, 감지 앱 데모 모드에서 "중지"를 눌렀는지 확인해 주세요.`,
      });
      setDemoTarget(null);
    } catch (error) {
      let message: string;
      if (error instanceof ApiError && error.status === 404) {
        message = "없거나 폐기된 기기입니다. 목록을 새로 불러옵니다.";
        void loadFirst();
      } else if (isForbidden(error)) {
        message = "이 기기의 데모 모드를 바꿀 권한이 없습니다.";
      } else {
        message = error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.";
      }
      if (isDemoModeAllowed) {
        setDemoError(message);
      } else {
        setNotice({ tone: "warning", text: message });
      }
    } finally {
      setDemoBusyId(null);
    }
  }

  function openDemoOn(device: AdminDeviceListItem) {
    setNotice(null);
    setDemoError(null);
    setDemoTarget(device);
  }

  function closeDemoDialog() {
    if (demoBusyId) return;
    setDemoTarget(null);
    setDemoError(null);
  }

  return (
    <>
      <h1 className="text-big font-bold text-fg-strong">기기 목록</h1>
      {notice ? <Alert tone={notice.tone}>{notice.text}</Alert> : null}
      <Card
        title="등록된 기기"
        titleAs="h2"
        aside={
          <Button variant="secondary" size="small" onClick={() => void loadFirst()} disabled={list.kind === "loading"}>
            새로 고침
          </Button>
        }
      >
        {list.kind === "loading" ? <ListState state="loading" /> : null}
        {list.kind === "error" ? <ListState state="error" errorMessage="기기 목록을 불러오지 못했습니다." onRetry={() => void loadFirst()} /> : null}
        {list.kind === "forbidden" ? <ForbiddenNotice onHome={() => void loadFirst()}>관리자 권한이 바뀌었을 수 있습니다.</ForbiddenNotice> : null}
        {list.kind === "ready" && list.items.length === 0 && !list.nextCursor ? (
          <ListState state="empty" emptyMessage="등록된 기기가 없습니다. 대상자 상세의 기기 탭에서 기기를 추가하세요." />
        ) : null}
        {list.kind === "ready" && (list.items.length > 0 || list.nextCursor) ? (
          <div className="flex flex-col gap-4">
            {list.items.length > 0 ? (
              // KRDS 기본 스타일이 표를 고정 배치(`table-layout: fixed`)로 둬서 13개 열이 폭을 똑같이 나눠 가졌고, 1280 폭에서는 한 칸이 75px쯤이라 글자가 여러 줄로 쪼개졌습니다.
              // 열 너비를 내용에 맞추고(`table-auto`) 칸 안에서 줄을 바꾸지 않게 해, 넘치는 만큼은 표를 감싼 틀이 옆으로 밀리게 합니다(이슈 1065).
              <div className="overflow-x-auto">
                <table className="w-full table-auto whitespace-nowrap text-left">
                  <caption className="sr-only">등록된 기기</caption>
                  <thead className="border-b border-border text-meta text-fg-subtle">
                    <tr>
                      <th scope="col" className="py-2 pr-4">대상자</th>
                      <th scope="col" className="py-2 pr-4">위치</th>
                      <th scope="col" className="py-2 pr-4">온라인 여부</th>
                      <th scope="col" className="py-2 pr-4">마지막 수신</th>
                      <th scope="col" className="py-2 pr-4">배터리</th>
                      <th scope="col" className="py-2 pr-4">온도</th>
                      <th scope="col" className="py-2 pr-4">앱 버전</th>
                      <th scope="col" className="py-2 pr-4">추론 fps</th>
                      <th scope="col" className="py-2 pr-4">경고</th>
                      <th scope="col" className="py-2 pr-4">토큰 상태</th>
                      <th scope="col" className="py-2 pr-4">데모 모드</th>
                      <th scope="col" className="py-2 pr-4">등록 시각</th>
                      <th scope="col" className="py-2">처리</th>
                    </tr>
                  </thead>
                  <tbody>
                    {list.items.map((d) => (
                      <tr key={d.id} className="border-b border-divider">
                        <td className="py-2 pr-4">
                          <span className="font-bold">{d.recipientName}</span> <span className="text-fg-subtle">{d.recipientCode}</span>
                        </td>
                        <th scope="row" className="py-2 pr-4 font-normal">
                          {LOCATION_LABEL[d.location]} · {d.label}
                        </th>
                        <td className="py-2 pr-4">
                          <ConnectionCell health={d.health} />
                        </td>
                        <td className="py-2 pr-4">{d.health.lastHeartbeatAt ? formatKstDateTime(d.health.lastHeartbeatAt) : NO_VALUE}</td>
                        <td className="py-2 pr-4">
                          {batteryText(d.health)}
                          {d.health.connection === "OFFLINE" && d.health.lastBatteryPct !== null ? (
                            <span className="block text-meta text-fg-subtle">마지막 신호</span>
                          ) : null}
                        </td>
                        <td className="py-2 pr-4">{temperatureText(d.health.lastTemperatureC)}</td>
                        <td className="py-2 pr-4">{d.health.appVersion}</td>
                        <td className="py-2 pr-4">{fpsText(d.health.lastActualFps)}</td>
                        <td className="py-2 pr-4">
                          {d.health.warnings.length > 0 ? (
                            <ul className="flex flex-wrap gap-1" aria-label="경고">
                              {warningLabels(d.health.warnings).map((label) => (
                                <li key={label}>
                                  <Badge tone="danger">{label}</Badge>
                                </li>
                              ))}
                            </ul>
                          ) : (
                            <span className="text-fg-subtle">{NO_VALUE}</span>
                          )}
                        </td>
                        <td className="py-2 pr-4">
                          <Badge tone={DEVICE_STATUS[d.status].tone}>{DEVICE_STATUS[d.status].label}</Badge>
                        </td>
                        <td className="py-2 pr-4">
                          <div className="flex flex-col items-start gap-1">
                            {d.isDemoModeAllowed ? <Badge tone="warning">허용</Badge> : <span className="text-fg-subtle">꺼짐</span>}
                            {d.status === "ACTIVE" ? (
                              <Button
                                variant="secondary"
                                size="small"
                                onClick={() => (d.isDemoModeAllowed ? void setDemoMode(d, false) : openDemoOn(d))}
                                disabled={demoBusyId === d.id}
                                aria-label={`${deviceName(d)} 데모 모드 ${d.isDemoModeAllowed ? "끄기" : "허용"}`}
                              >
                                {d.isDemoModeAllowed ? "끄기" : "허용"}
                              </Button>
                            ) : null}
                          </div>
                        </td>
                        <td className="py-2 pr-4">{formatKstDateTime(d.registeredAt)}</td>
                        <td className="py-2">
                          {d.status === "ACTIVE" ? (
                            <Button variant="secondary" size="small" onClick={() => openRevoke(d)} aria-label={`${deviceName(d)} 토큰 폐기`}>
                              토큰 폐기
                            </Button>
                          ) : (
                            <span className="text-meta text-fg-subtle">{d.revokedAt ? `${formatKstDateTime(d.revokedAt)} 폐기` : "폐기됨"}</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
            {list.moreError ? <ListState state="error" errorMessage="다음 목록을 불러오지 못했습니다." onRetry={() => void loadMore()} /> : null}
            {list.nextCursor && !list.moreError ? (
              <Button variant="secondary" size="medium" onClick={() => void loadMore()} disabled={list.loadingMore}>
                {list.loadingMore ? "불러오는 중" : "더 보기"}
              </Button>
            ) : null}
          </div>
        ) : null}
      </Card>

      <ConfirmDialog
        open={demoTarget !== null}
        title="데모 모드 허용"
        confirmLabel="허용"
        onConfirm={() => (demoTarget ? void setDemoMode(demoTarget, true) : undefined)}
        onCancel={closeDemoDialog}
        busy={demoBusyId !== null}
      >
        {demoTarget ? (
          <div className="flex flex-col gap-2">
            <p className="font-bold text-fg-strong">{deviceName(demoTarget)}</p>
            <p>감지 앱에서 시연용 영상을 넣을 수 있게 됩니다. 켜 둔 동안에는 이 기기의 실제 감지도 테스트로 표시됩니다(알림은 그대로 나갑니다).</p>
            <p>
              시연이 끝나면 먼저 감지 앱 데모 모드에서 "중지"를 누른 뒤 꺼 주세요. 끈 뒤에도 감지 앱은 다음 설정 받기 때까지 데모 영상을 이어 넣을 수 있고, 그 사이 생긴
              사건은 실제 사건으로 처리됩니다.
            </p>
            {demoError ? <Alert tone="danger">{demoError}</Alert> : null}
          </div>
        ) : null}
      </ConfirmDialog>

      <ConfirmDialog open={target !== null} title="토큰 폐기" confirmLabel="토큰 폐기" tone="danger" onConfirm={() => void revoke()} onCancel={closeDialog} busy={busy}>
        {target ? (
          <div className="flex flex-col gap-2">
            <p className="font-bold text-fg-strong">{deviceName(target)}</p>
            <p>이 기기는 다시 등록해야 합니다. 폐기하면 이 기기의 요청이 바로 거부되고, 되돌릴 수 없습니다.</p>
            {dialogError ? <Alert tone="danger">{dialogError}</Alert> : null}
          </div>
        ) : null}
      </ConfirmDialog>
    </>
  );
}

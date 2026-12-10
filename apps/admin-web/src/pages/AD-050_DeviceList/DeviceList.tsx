import { Alert, Badge, Button, Card, ConfirmDialog, ForbiddenNotice, formatKstDateTime, ListState } from "@ai-care/ui";
import type { AdminDeviceListItem } from "@ai-care/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, isForbidden } from "../../api/index.js";
import { DEVICE_STATUS, LOCATION_LABEL } from "../../features/devices/labels.js";
import { useServices } from "../../session/SessionProvider.js";

type ListLoad =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "forbidden" }
  | { kind: "ready"; items: AdminDeviceListItem[]; nextCursor: string | null; loadingMore: boolean; moreError: boolean };

type Notice = { tone: "success" | "warning"; text: string };

const deviceName = (d: AdminDeviceListItem) => `${d.recipientName} ${LOCATION_LABEL[d.location]} · ${d.label}`;

/**
 * `AD-050` 기기 목록(명세 05장 9, 02 F-DEV-05, 이슈 #94).
 * 이 이슈는 표의 틀(대상자, 위치, 토큰 상태, 등록 시각)과 "토큰 폐기"만 만듭니다.
 * 온라인 여부·마지막 수신·배터리·온도·앱 버전·추론 fps 칸과 경고 표시는 #121이, "데모 모드 허용" 전환은 #162가 더합니다.
 * 폐기는 되돌릴 수 없어 확인 창("이 기기는 다시 등록해야 합니다", 명세 05장 11)을 거칩니다.
 */
export function DeviceList() {
  const { api } = useServices();
  const [list, setList] = useState<ListLoad>({ kind: "loading" });
  const [target, setTarget] = useState<AdminDeviceListItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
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
              <table className="w-full text-left">
                <caption className="sr-only">등록된 기기</caption>
                <thead className="border-b border-border text-meta text-fg-subtle">
                  <tr>
                    <th scope="col" className="py-2 pr-4">대상자</th>
                    <th scope="col" className="py-2 pr-4">위치</th>
                    <th scope="col" className="py-2 pr-4">토큰 상태</th>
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
                        <Badge tone={DEVICE_STATUS[d.status].tone}>{DEVICE_STATUS[d.status].label}</Badge>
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

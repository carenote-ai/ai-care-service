import type { RecipientDeviceListItem } from "@ai-care/contracts";
import { Alert, Badge, Button, Card, ConfirmDialog, ListState, Modal, QrCode, TimerBar, formatKstDateTime } from "@ai-care/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, isForbidden, isInaccessible } from "../../api/index.js";
import { canMakeRegistrationQr, recipientPhoneQrText } from "../../features/recipient/qrPayload.js";
import { useServices } from "../../session/SessionProvider.js";

/** 등록 여부를 다시 묻는 간격. 기기 등록 QR 창과 같은 3초입니다. */
const POLL_MS = 3000;

type Load = { kind: "loading" } | { kind: "error" } | { kind: "gone" } | { kind: "ready"; phones: RecipientDeviceListItem[] };

/** QR 창의 상태. 등록 코드가 든 QR 글자는 `issued`에만 있고, 등록·만료·닫기와 함께 버립니다. */
type Qr =
  | { kind: "closed" }
  | { kind: "issuing" }
  | { kind: "issued"; qrText: string; expiresAtMs: number; totalMs: number; clockOffsetMs: number; knownIds: string[] }
  | { kind: "registered" }
  | { kind: "expired" };

const STATUS = { ACTIVE: { label: "사용 중", tone: "information" }, REVOKED: { label: "연결 끊김", tone: "gray" } } as const;

function errorText(error: unknown): string {
  if (isForbidden(error)) return "담당 대상자의 폰만 관리할 수 있습니다.";
  return error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.";
}

function remainingText(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}분 ${seconds % 60}초 남음`;
}

/**
 * `ST-040` 기기 탭 아래쪽 "대상자 폰" 구역(배정된 생활지원사, 명세 02 F-AUTH-11, 05장 ST-040, 부록 B 356번 `[제안]`, 보안 확인 전, #958).
 * 동작은 관리자 웹 `AD-042` 대상자 폰 탭과 같습니다: 등록 QR 만들기(만든 사람이 대상자 폰으로 직접 찍게 함), 등록 현황, 연결 끊기(확인 창).
 * - QR에는 종류·서버 주소·1회용 등록 코드만 넣습니다. 코드는 글자로 보이지 않고 저장하지 않습니다. 남은 시간은 서버 시각 기준입니다.
 * - 등록 여부는 3초마다 폰 목록을 다시 불러 새 폰이 생겼는지로 압니다(등록 코드 상태 조회 API는 없음).
 */
export function RecipientPhoneSection({ recipientId }: { recipientId: string }) {
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [qr, setQr] = useState<Qr>({ kind: "closed" });
  const [problem, setProblem] = useState<string | null>(null);
  const [pollFailed, setPollFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [canMakeQr] = useState(() => canMakeRegistrationQr());
  const [confirming, setConfirming] = useState<RecipientDeviceListItem | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // 늦게 온 발급 응답이 새 발급을 덮지 않게 합니다.
  const issueSeq = useRef(0);
  const apiRef = useRef(api);
  apiRef.current = api;

  const loadPhones = useCallback(async () => {
    try {
      setLoad({ kind: "ready", phones: await api.listRecipientPhones(recipientId) });
    } catch (error) {
      setLoad({ kind: isInaccessible(error) ? "gone" : "error" });
    }
  }, [api, recipientId]);

  useEffect(() => {
    void loadPhones();
  }, [loadPhones]);

  async function issue() {
    if (!canMakeQr) return;
    const seq = ++issueSeq.current;
    setProblem(null);
    setPollFailed(false);
    setNotice(null);
    setQr({ kind: "issuing" });
    try {
      const knownIds = (await api.listRecipientPhones(recipientId)).map((phone) => phone.id);
      const issued = await api.issueRecipientRegistrationCode(recipientId);
      if (seq !== issueSeq.current) return;
      const qrText = recipientPhoneQrText(issued.code);
      if (qrText === null) {
        setQr({ kind: "closed" });
        setProblem("등록 QR을 만들 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
        return;
      }
      const serverNow = Date.parse(issued.serverTime);
      const expiresAtMs = Date.parse(issued.expiresAt);
      const clientNow = Date.now();
      setNow(clientNow);
      setQr({ kind: "issued", qrText, expiresAtMs, totalMs: Math.max(1, expiresAtMs - serverNow), clockOffsetMs: serverNow - clientNow, knownIds });
    } catch (error) {
      if (seq !== issueSeq.current) return;
      setQr({ kind: "closed" });
      setProblem(errorText(error));
    }
  }

  function closeQr() {
    issueSeq.current += 1;
    setQr({ kind: "closed" });
    void loadPhones();
  }

  const issued = qr.kind === "issued" ? qr : null;

  // 3초마다 새 폰이 생겼는지 봅니다.
  useEffect(() => {
    if (!issued) return;
    let stopped = false;
    const knownIds = new Set(issued.knownIds);
    const timer = setInterval(() => {
      apiRef.current.listRecipientPhones(recipientId).then(
        (phones) => {
          if (stopped) return;
          setPollFailed(false);
          if (phones.some((phone) => !knownIds.has(phone.id))) setQr({ kind: "registered" });
        },
        () => {
          if (!stopped) setPollFailed(true);
        },
      );
    }, POLL_MS);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      stopped = true;
      clearInterval(timer);
      clearInterval(clock);
    };
  }, [issued, recipientId]);

  const remainingMs = issued ? issued.expiresAtMs - (now + issued.clockOffsetMs) : 0;
  useEffect(() => {
    if (issued && remainingMs <= 0) setQr({ kind: "expired" });
  }, [issued, remainingMs]);

  useEffect(() => {
    if (qr.kind === "registered") void loadPhones();
  }, [qr.kind, loadPhones]);

  async function revoke() {
    if (!confirming || revoking) return;
    setRevoking(true);
    setProblem(null);
    try {
      await api.revokeRecipientPhone(confirming.id);
      setNotice("연결을 끊었습니다. 그 폰은 다시 등록해야 도움 요청과 본인 확인을 할 수 있습니다.");
      await loadPhones();
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setConfirming(null);
      setRevoking(false);
    }
  }

  return (
    <Card
      title="대상자 폰"
      aside={
        <Button size="small" onClick={() => void issue()} disabled={!canMakeQr || qr.kind === "issuing"}>
          등록 QR 만들기
        </Button>
      }
    >
      <p className="text-meta text-fg-subtle">대상자가 쓰는 폰에서 QR을 찍으면 로그인 없이 도움 요청과 본인 확인을 할 수 있습니다. 스마트폰이 없는 대상자는 등록하지 않습니다.</p>
      {problem ? <Alert tone="danger">{problem}</Alert> : null}
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      {!canMakeQr ? <Alert tone="warning">이 화면을 https로 열어야 등록 QR을 만들 수 있습니다.</Alert> : null}
      {load.kind === "loading" ? <ListState state="loading" /> : null}
      {load.kind === "gone" ? <Alert tone="warning">이 내용을 볼 수 없습니다</Alert> : null}
      {load.kind === "error" ? <ListState state="error" errorMessage="대상자 폰 목록을 불러오지 못했습니다." onRetry={() => void loadPhones()} /> : null}
      {load.kind === "ready" && load.phones.length === 0 ? <ListState state="empty" emptyMessage="등록된 대상자 폰이 없습니다." /> : null}
      {load.kind === "ready" && load.phones.length > 0 ? (
        <ul className="flex flex-col divide-y divide-divider" aria-label="등록된 대상자 폰">
          {load.phones.map((phone) => (
            <li key={phone.id} className="flex flex-wrap items-center gap-2 py-2">
              <div className="flex flex-1 flex-col">
                <span>{`${formatKstDateTime(phone.registeredAt)} 등록 · 앱 ${phone.appVersion}`}</span>
                <span className="text-meta text-fg-subtle">{phone.lastSeenAt ? `마지막 접속 ${formatKstDateTime(phone.lastSeenAt)}` : "접속 기록 없음"}</span>
              </div>
              <Badge tone={STATUS[phone.status].tone}>{STATUS[phone.status].label}</Badge>
              {phone.status === "ACTIVE" ? (
                <Button variant="tertiary" size="small" aria-label={`${formatKstDateTime(phone.registeredAt)}에 등록한 폰 연결 끊기`} onClick={() => setConfirming(phone)}>
                  연결 끊기
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      <Modal open={qr.kind !== "closed"} onClose={closeQr} title="대상자 폰 등록 QR" size="md">
        {qr.kind === "issuing" ? <ListState state="loading" /> : null}
        {issued ? (
          <div className="flex flex-col gap-4">
            <p className="text-meta text-fg-subtle">대상자 폰의 앱 첫 화면에서 이 QR을 찍으세요. 한 번 쓰면 다시 쓸 수 없습니다.</p>
            <QrCode value={issued.qrText} label="대상자 폰 등록 QR" />
            <TimerBar ratio={remainingMs / issued.totalMs} label={remainingText(remainingMs)} hint="지나면 새로 만들어야 합니다" />
            <p role="status" className="text-meta text-fg-subtle">
              {pollFailed ? "등록 여부를 확인하지 못했습니다. 다시 확인하는 중입니다." : "폰 등록을 기다리는 중입니다."}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" size="medium" onClick={() => void issue()}>
                새로 만들기
              </Button>
              <Button variant="tertiary" size="medium" onClick={closeQr}>
                닫기
              </Button>
            </div>
          </div>
        ) : null}
        {qr.kind === "expired" ? (
          <div className="flex flex-col gap-4">
            <Alert tone="warning" title="QR이 만료됐습니다">
              폰을 등록하려면 QR을 새로 만드세요.
            </Alert>
            <div className="flex flex-wrap gap-2">
              <Button size="medium" onClick={() => void issue()}>
                새로 만들기
              </Button>
              <Button variant="tertiary" size="medium" onClick={closeQr}>
                닫기
              </Button>
            </div>
          </div>
        ) : null}
        {qr.kind === "registered" ? (
          <div className="flex flex-col gap-4">
            <Alert tone="success" title="등록 완료">
              대상자 폰이 등록됐습니다.
            </Alert>
            <Button size="medium" onClick={closeQr}>
              닫기
            </Button>
          </div>
        ) : null}
      </Modal>

      <ConfirmDialog
        open={confirming !== null}
        title="대상자 폰 연결을 끊을까요?"
        confirmLabel="연결 끊기"
        tone="danger"
        busy={revoking}
        onConfirm={() => void revoke()}
        onCancel={() => setConfirming(null)}
      >
        <p>결과: 이 폰에서 도움 요청과 본인 확인을 할 수 없게 됩니다.</p>
      </ConfirmDialog>
    </Card>
  );
}

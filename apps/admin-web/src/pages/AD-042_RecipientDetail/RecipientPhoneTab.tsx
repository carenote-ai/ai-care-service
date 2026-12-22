import type { RecipientDeviceListItem, RecipientRegistrationCodeCreateResponse } from "@ai-care/contracts";
import { Alert, Badge, Button, Card, formatKstDateTime, ListState, Modal, QrCode, TimerBar } from "@ai-care/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, isForbidden } from "../../api/index.js";
import { canMakeRegistrationQr } from "../../features/devices/qrPayload.js";
import { recipientPhoneQrText, recipientPhoneServerUrl } from "../../features/devices/recipientPhoneQr.js";
import { useServices } from "../../session/SessionProvider.js";

/** 등록 여부를 다시 묻는 간격. 기기 등록 QR 창(`AD-043`)과 같은 3초입니다. */
const POLL_MS = 3000;

type Load = { kind: "loading" } | { kind: "error" } | { kind: "ready"; phones: RecipientDeviceListItem[] };

/** 코드 창의 상태. 등록 코드가 든 QR 글자는 `issued`에만 있고, 등록·만료·닫기와 함께 버립니다. */
type Qr =
  | { kind: "closed" }
  | { kind: "issuing" }
  | { kind: "issued"; qrText: string; expiresAtMs: number; totalMs: number; clockOffsetMs: number; knownIds: string[] }
  | { kind: "registered" }
  | { kind: "expired" };

const STATUS = { ACTIVE: { label: "사용 중", tone: "information" }, REVOKED: { label: "연결 끊김", tone: "gray" } } as const;

function errorText(error: unknown): string {
  if (isForbidden(error)) return "대상자 폰을 관리할 권한이 없습니다.";
  if (error instanceof ApiError && error.status === 404) return "없는 대상자이거나 없는 폰입니다. 화면을 새로 불러와 주세요.";
  return error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.";
}

function remainingText(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}분 ${seconds % 60}초 남음`;
}

/**
 * `AD-042` 대상자 폰 탭(명세 05장 9·11, 02 F-AUTH-11, 이슈 #169).
 * 등록한 대상자 폰(등록 시각, 앱 버전, 마지막 접속, 상태)을 보이고, 등록 QR을 만들고, 연결을 끊습니다.
 * - QR에는 종류·서버 주소·1회용 등록 코드만 들어갑니다. 남은 시간은 서버 시각 기준입니다. 코드는 글자로 보이지 않고 저장하지 않습니다.
 * - 등록 여부는 3초마다 폰 목록을 다시 불러 새 폰이 생겼는지로 압니다(등록 코드 상태 조회 API는 없음).
 * - 연결 끊기는 확인 창을 거칩니다("이 폰에서 도움 요청과 본인 확인을 할 수 없게 됩니다", 05장 11).
 * 보안 확인 전(회의1202 확인 7, 28번): 등록 코드, 다시 로그인하지 않는 기간, 연결 끊는 방법은 확정이 아닙니다.
 */
export function RecipientPhoneTab({ recipientId }: { recipientId: string }) {
  const { api } = useServices();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [qr, setQr] = useState<Qr>({ kind: "closed" });
  const [problem, setProblem] = useState<string | null>(null);
  const [pollFailed, setPollFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [canMakeQr] = useState(() => canMakeRegistrationQr(recipientPhoneServerUrl()));
  const [confirming, setConfirming] = useState<RecipientDeviceListItem | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // 늦게 온 발급 응답이 새 발급을 덮지 않게 합니다.
  const issueSeq = useRef(0);

  const loadPhones = useCallback(async () => {
    setLoad({ kind: "loading" });
    try {
      setLoad({ kind: "ready", phones: await api.listRecipientPhones(recipientId) });
    } catch {
      setLoad({ kind: "error" });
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
      const issued: RecipientRegistrationCodeCreateResponse = await api.issueRecipientRegistrationCode(recipientId);
      if (seq !== issueSeq.current) return;
      const qrText = recipientPhoneQrText(issued.code);
      if (qrText === null) {
        setQr({ kind: "closed" });
        setProblem("등록 QR을 만들 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
        return;
      }
      const serverNow = Date.parse(issued.serverTime);
      const expiresAtMs = Date.parse(issued.expiresAt);
      // 시계는 한 번만 읽습니다. 두 번 읽으면 그 사이 흐른 1ms 때문에 남은 시간이 유효 시간을 넘어 올림됩니다.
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
  const apiRef = useRef(api);
  apiRef.current = api;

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

  // 창이 닫히면 목록을 다시 불러 새로 등록한 폰이 보이게 합니다.
  useEffect(() => {
    if (qr.kind === "registered") void loadPhones();
  }, [qr.kind, loadPhones]);

  async function revoke() {
    if (!confirming || revoking) return;
    setRevoking(true);
    setProblem(null);
    try {
      await api.revokeRecipientPhone(confirming.id);
      setConfirming(null);
      setNotice("연결을 끊었습니다. 그 폰은 다시 등록해야 도움 요청과 본인 확인을 할 수 있습니다.");
      await loadPhones();
    } catch (error) {
      setConfirming(null);
      setProblem(errorText(error));
    } finally {
      setRevoking(false);
    }
  }

  return (
    <Card
      title="대상자 폰"
      titleAs="h2"
      aside={
        <Button size="small" onClick={() => void issue()} disabled={qr.kind === "issuing"}>
          등록 QR 만들기
        </Button>
      }
    >
      <p className="text-meta text-fg-subtle">
        대상자가 쓰는 폰에서 QR을 찍으면 로그인 없이 도움 요청과 본인 확인을 할 수 있습니다. 스마트폰이 없는 대상자는 등록하지 않습니다.
      </p>
      {problem ? <Alert tone="danger">{problem}</Alert> : null}
      {notice ? <Alert tone="success">{notice}</Alert> : null}
      {!canMakeQr ? (
        <Alert tone="warning" title="이 주소에서는 등록 QR을 만들 수 없습니다">
          등록 QR에는 https 서버 주소만 넣을 수 있습니다. https 주소의 관리자 웹에서 다시 열어 주세요.
        </Alert>
      ) : null}
      {load.kind === "loading" ? <ListState state="loading" /> : null}
      {load.kind === "error" ? <ListState state="error" errorMessage="대상자 폰 목록을 불러오지 못했습니다." onRetry={() => void loadPhones()} /> : null}
      {load.kind === "ready" && load.phones.length === 0 ? <ListState state="empty" emptyMessage="등록된 대상자 폰이 없습니다." /> : null}
      {load.kind === "ready" && load.phones.length > 0 ? (
        <table className="w-full text-left">
          <caption className="sr-only">등록된 대상자 폰</caption>
          <thead className="border-b border-border text-meta text-fg-subtle">
            <tr>
              <th scope="col" className="py-2 pr-4">등록 시각</th>
              <th scope="col" className="py-2 pr-4">앱 버전</th>
              <th scope="col" className="py-2 pr-4">마지막 접속</th>
              <th scope="col" className="py-2 pr-4">상태</th>
              <th scope="col" className="py-2">
                <span className="sr-only">연결 끊기</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {load.phones.map((phone) => (
              <tr key={phone.id} className="border-b border-divider">
                <td className="py-2 pr-4">{formatKstDateTime(phone.registeredAt)}</td>
                <td className="py-2 pr-4">{phone.appVersion}</td>
                <td className="py-2 pr-4">{phone.lastSeenAt ? formatKstDateTime(phone.lastSeenAt) : "접속 기록 없음"}</td>
                <td className="py-2 pr-4">
                  <Badge tone={STATUS[phone.status].tone}>{STATUS[phone.status].label}</Badge>
                </td>
                <td className="py-2">
                  {phone.status === "ACTIVE" ? (
                    <Button variant="tertiary" size="small" aria-label={`${formatKstDateTime(phone.registeredAt)}에 등록한 폰 연결 끊기`} onClick={() => setConfirming(phone)}>
                      연결 끊기
                    </Button>
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}

      <Modal open={qr.kind !== "closed"} onClose={closeQr} title="대상자 폰 등록 QR" size="md">
        {qr.kind === "issuing" ? <ListState state="loading" /> : null}
        {issued ? (
          <div className="flex flex-col gap-4">
            <p className="text-meta text-fg-subtle">대상자 폰의 앱 첫 화면에서 이 QR을 찍으세요. 한 번 쓰면 다시 쓸 수 없고, 직접 전달합니다.</p>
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

      <Modal
        open={confirming !== null}
        onClose={() => (revoking ? undefined : setConfirming(null))}
        title="연결 끊기"
        size="md"
        actions={
          <>
            <Button variant="tertiary" size="medium" onClick={() => setConfirming(null)} disabled={revoking}>
              취소
            </Button>
            <Button size="medium" onClick={() => void revoke()} disabled={revoking}>
              {revoking ? "끊는 중" : "연결 끊기"}
            </Button>
          </>
        }
      >
        <p>이 폰에서 도움 요청과 본인 확인을 할 수 없게 됩니다.</p>
      </Modal>
    </Card>
  );
}

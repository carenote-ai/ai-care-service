import { useEffect, useRef, useState } from "react";
import { Alert } from "./Alert.js";
import { Button } from "./Button.js";
import { ChoiceChips, type ChoiceChipsOption } from "./ChoiceChips.js";
import { Modal } from "./Modal.js";
import { QrCode } from "./QrCode.js";
import { TextInput } from "./TextInput.js";
import { TimerBar } from "./TimerBar.js";

/** 등록 여부를 다시 묻는 간격(명세 05장 9 `AD-043`: 3초마다 확인) */
export const REGISTRATION_POLL_MS = 3000;

type Step<L extends string> =
  | { kind: "form" }
  | { kind: "issuing" }
  /** `qrText`(등록 코드가 든 글자)는 이 상태에만 있습니다. 등록·만료·닫기와 함께 버립니다. */
  | { kind: "issued"; codeId: string; qrText: string; expiresAtMs: number; totalMs: number; clockOffsetMs: number }
  | { kind: "registered"; location: L; label: string }
  | { kind: "expired" };

function remainingText(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}분 ${seconds % 60}초 남음`;
}

export type DeviceRegistrationDialogProps<L extends string> = {
  onClose: () => void;
  /** 위치 라벨 선택지(침실·거실·현관·주방·기타) */
  locationOptions: ReadonlyArray<ChoiceChipsOption<L>>;
  /** 표시 이름 글자 수 */
  labelMax: number;
  /** 이 서버 주소로 QR을 만들 수 있는지(https만) */
  canMakeQr: boolean;
  /** 코드 발급 `POST /recipients/{recipientId}/device-registration-codes` */
  issueCode: (body: { location: L; label: string }) => Promise<{ codeId: string; code: string; expiresAt: string; serverTime: string }>;
  /** 코드 상태 `GET /device-registration-codes/{codeId}` */
  getCodeStatus: (codeId: string) => Promise<{ status: string; device: { location: L; label: string } | null }>;
  /** QR에 넣을 글자. 형식에 맞지 않으면 `null` */
  qrText: (code: string) => string | null;
  /** 발급 실패를 화면 문구로 바꿉니다. */
  errorText: (error: unknown) => string;
  /** QR을 만들 수 없을 때의 안내 */
  blockedText: string;
};

/**
 * 기기 등록 QR 창(명세 05장 9 `AD-043`, `ST-040` "기기 추가", 02 F-DEV-01, 이슈 #94·#658). 관리자 웹과 care-app이 함께 씁니다.
 * 서버 호출과 QR 글자 만들기는 쓰는 앱이 넘깁니다.
 * - 위치 라벨을 고르고 표시 이름을 적으면 등록 코드를 발급받아 QR로 보입니다. QR에는 서버 주소와 등록 코드만 들어 있습니다.
 * - 남은 시간은 서버 시각 기준으로 셉니다(응답의 `serverTime`과 `expiresAt`). 지나면 만료로 바꾸고 QR을 지웁니다.
 * - 3초마다 상태를 물어, 기기가 등록되면 "등록 완료"로 바뀝니다.
 * - `canMakeQr`가 거짓이면(로컬 개발의 `http://localhost` 등) 코드를 발급하지 않고 안내만 보입니다.
 *   감지 폰이 닿지 못하거나 등록 코드를 평문으로 보내게 되기 때문입니다.
 * - 등록 코드는 글자로 보이지 않고, 브라우저 저장소에도 두지 않습니다(이 부품의 상태에만 있음).
 */
export function DeviceRegistrationDialog<L extends string>({
  onClose,
  locationOptions,
  labelMax,
  canMakeQr,
  issueCode,
  getCodeStatus,
  qrText: toQrText,
  errorText,
  blockedText,
}: DeviceRegistrationDialogProps<L>) {
  const [location, setLocation] = useState<L | null>(null);
  const [label, setLabel] = useState("");
  const [touched, setTouched] = useState(false);
  const [step, setStep] = useState<Step<L>>({ kind: "form" });
  const [problem, setProblem] = useState<string | null>(null);
  const [pollFailed, setPollFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // 늦게 온 발급 응답이 새 발급을 덮지 않게 합니다.
  const issueSeq = useRef(0);

  const trimmed = label.trim();
  const locationError = touched && location === null ? "위치 라벨을 골라 주세요." : undefined;
  const labelError = touched && trimmed === "" ? "표시 이름을 입력해 주세요." : undefined;

  async function issue() {
    setTouched(true);
    if (!canMakeQr || location === null || trimmed === "") return;
    const seq = ++issueSeq.current;
    setProblem(null);
    setPollFailed(false);
    setStep({ kind: "issuing" });
    try {
      const issued = await issueCode({ location, label: trimmed });
      if (seq !== issueSeq.current) return;
      const qrText = toQrText(issued.code);
      if (qrText === null) {
        // 발급 응답이 QR 형식에 맞지 않는 드문 경우입니다. QR을 그리지 않습니다.
        setStep({ kind: "form" });
        setProblem("등록 QR을 만들 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
        return;
      }
      const serverNow = Date.parse(issued.serverTime);
      const expiresAtMs = Date.parse(issued.expiresAt);
      // 시계는 한 번만 읽습니다. 두 번 읽으면 그 사이 흐른 1ms 때문에 남은 시간이 유효 시간을 넘어 "10분 1초"로 올림됩니다.
      const clientNow = Date.now();
      setNow(clientNow);
      setStep({
        kind: "issued",
        codeId: issued.codeId,
        qrText,
        expiresAtMs,
        totalMs: Math.max(1, expiresAtMs - serverNow),
        clockOffsetMs: serverNow - clientNow,
      });
    } catch (error) {
      if (seq !== issueSeq.current) return;
      setStep({ kind: "form" });
      setProblem(errorText(error));
    }
  }

  // 부르는 화면이 그릴 때마다 새 함수를 넘겨도 확인 간격이 처음부터 다시 시작하지 않게 합니다.
  const getStatusRef = useRef(getCodeStatus);
  getStatusRef.current = getCodeStatus;

  const issuedCodeId = step.kind === "issued" ? step.codeId : null;

  // 3초마다 등록 여부를 묻습니다.
  useEffect(() => {
    if (issuedCodeId === null) return;
    let stopped = false;
    const timer = setInterval(() => {
      getStatusRef.current(issuedCodeId).then(
        (status) => {
          if (stopped) return;
          setPollFailed(false);
          if (status.status === "USED") {
            setStep((current) =>
              current.kind === "issued" && current.codeId === issuedCodeId
                ? { kind: "registered", location: status.device?.location ?? location!, label: status.device?.label ?? trimmed }
                : current,
            );
          } else if (status.status === "EXPIRED") {
            setStep((current) => (current.kind === "issued" && current.codeId === issuedCodeId ? { kind: "expired" } : current));
          }
        },
        () => {
          if (!stopped) setPollFailed(true);
        },
      );
    }, REGISTRATION_POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
    // 위치·표시 이름은 발급한 뒤 바뀌지 않으므로(입력란이 보이지 않음) 의존 목록에 넣지 않습니다.
  }, [issuedCodeId]);

  // 남은 시간을 1초마다 다시 셉니다.
  useEffect(() => {
    if (issuedCodeId === null) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [issuedCodeId]);

  const remainingMs = step.kind === "issued" ? step.expiresAtMs - (now + step.clockOffsetMs) : 0;
  useEffect(() => {
    if (step.kind === "issued" && remainingMs <= 0) setStep({ kind: "expired" });
  }, [step.kind, remainingMs]);

  const busy = step.kind === "issuing";
  const labelOf = (value: L) => locationOptions.find((option) => option.value === value)?.label ?? value;
  const summary = location ? `${labelOf(location)} · ${trimmed}` : trimmed;

  return (
    <Modal open onClose={onClose} title="기기 등록 QR" size="md">
      {problem ? <Alert tone="danger">{problem}</Alert> : null}

      {!canMakeQr ? (
        <div className="flex flex-col gap-4">
          <Alert tone="warning" title="이 주소에서는 등록 QR을 만들 수 없습니다">
            {blockedText}
          </Alert>
          <div className="cn-dialog-actions flex flex-wrap gap-2">
            <Button variant="tertiary" size="medium" onClick={onClose}>
              닫기
            </Button>
          </div>
        </div>
      ) : null}

      {canMakeQr && (step.kind === "form" || step.kind === "issuing") ? (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void issue();
          }}
        >
          <p className="text-meta text-fg-subtle">기기마다 QR을 따로 만듭니다. QR에는 서버 주소와 1회용 등록 코드만 들어갑니다.</p>
          <ChoiceChips<L> label="위치 라벨" options={locationOptions} value={location} onChange={setLocation} disabled={busy} error={locationError} />
          <TextInput
            label="표시 이름"
            hint={`예: 안방. ${labelMax}자까지`}
            value={label}
            maxLength={labelMax}
            onChange={(e) => setLabel(e.target.value)}
            disabled={busy}
            error={labelError}
          />
          <div className="cn-dialog-actions flex flex-wrap gap-2">
            <Button type="button" variant="tertiary" size="medium" onClick={onClose} disabled={busy}>
              닫기
            </Button>
            <Button type="submit" size="medium" disabled={busy}>
              {busy ? "만드는 중" : "QR 만들기"}
            </Button>
          </div>
        </form>
      ) : null}

      {step.kind === "issued" ? (
        <div className="flex flex-col gap-4">
          <p className="font-bold text-fg-strong">{summary}</p>
          <p className="text-meta text-fg-subtle">감지 앱의 기기 등록 화면에서 이 QR을 찍으세요. 한 번 쓰면 다시 쓸 수 없습니다.</p>
          <QrCode value={step.qrText} label="기기 등록 QR" />
          <TimerBar ratio={remainingMs / step.totalMs} label={remainingText(remainingMs)} hint="지나면 새로 만들어야 합니다" />
          <p role="status" className="text-meta text-fg-subtle">
            {pollFailed ? "등록 여부를 확인하지 못했습니다. 다시 확인하는 중입니다." : "기기 등록을 기다리는 중입니다."}
          </p>
          <div className="cn-dialog-actions flex flex-wrap gap-2">
            <Button variant="tertiary" size="medium" onClick={onClose}>
              닫기
            </Button>
            <Button variant="secondary" size="medium" onClick={() => void issue()}>
              새로 만들기
            </Button>
          </div>
        </div>
      ) : null}

      {step.kind === "expired" ? (
        <div className="flex flex-col gap-4">
          <Alert tone="warning" title="QR이 만료됐습니다">
            {summary} 기기를 등록하려면 QR을 새로 만드세요.
          </Alert>
          <div className="cn-dialog-actions flex flex-wrap gap-2">
            <Button variant="tertiary" size="medium" onClick={onClose}>
              닫기
            </Button>
            <Button size="medium" onClick={() => void issue()}>
              새로 만들기
            </Button>
          </div>
        </div>
      ) : null}

      {step.kind === "registered" ? (
        <div className="flex flex-col gap-4">
          <Alert tone="success" title="등록 완료">
            {labelOf(step.location)} · {step.label} 기기가 등록됐습니다.
          </Alert>
          <div className="cn-dialog-actions flex flex-wrap gap-2">
            <Button
              variant="secondary"
              size="medium"
              onClick={() => {
                setLocation(null);
                setLabel("");
                setTouched(false);
                setStep({ kind: "form" });
              }}
            >
              다른 기기 등록
            </Button>
            <Button size="medium" onClick={onClose}>
              닫기
            </Button>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}

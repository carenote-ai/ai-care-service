import { Alert, Button, ChoiceChips, Modal, TextInput, TimerBar } from "@ai-care/ui";
import type { CameraLocation } from "@ai-care/contracts";
import { useEffect, useRef, useState } from "react";
import { ApiError, isForbidden } from "../../api/index.js";
import { DEVICE_LABEL_MAX, LOCATION_LABEL, LOCATION_OPTIONS } from "../../features/devices/labels.js";
import { QrCode } from "../../features/devices/QrCode.js";
import { canMakeRegistrationQr, registrationQrText } from "../../features/devices/qrPayload.js";
import { useServices } from "../../session/SessionProvider.js";

/** 등록 여부를 다시 묻는 간격(명세 05장 9 `AD-043`: 3초마다 확인) */
export const REGISTRATION_POLL_MS = 3000;

type Step =
  | { kind: "form" }
  | { kind: "issuing" }
  /** `qrText`(등록 코드가 든 글자)는 이 상태에만 있습니다. 등록·만료·닫기와 함께 버립니다. */
  | { kind: "issued"; codeId: string; qrText: string; expiresAtMs: number; totalMs: number; clockOffsetMs: number }
  | { kind: "registered"; location: CameraLocation; label: string }
  | { kind: "expired" };

function remainingText(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}분 ${seconds % 60}초 남음`;
}

export interface DeviceRegistrationQrDialogProps {
  recipientId: string;
  onClose: () => void;
}

/**
 * `AD-043` 기기 등록 QR 창(명세 05장 9, 02 F-DEV-01, 이슈 #94).
 * - 위치 라벨을 고르고 표시 이름을 적으면 등록 코드를 발급받아 QR로 보입니다. QR에는 서버 주소와 등록 코드만 들어 있습니다.
 * - 남은 시간은 서버 시각 기준으로 셉니다(응답의 `serverTime`과 `expiresAt`). 지나면 만료로 바꾸고 QR을 지웁니다.
 * - 3초마다 상태를 물어, 기기가 등록되면 "등록 완료"로 바뀝니다.
 * - 이 화면의 서버 주소가 https 출처가 아니면(로컬 개발의 `http://localhost` 등) 코드를 발급하지 않고 안내만 보입니다.
 *   감지 폰이 닿지 못하거나 등록 코드를 평문으로 보내게 되기 때문입니다.
 * - 등록 코드는 글자로 보이지 않고, 브라우저 저장소에도 두지 않습니다(이 부품의 상태에만 있음).
 */
export function DeviceRegistrationQrDialog({ recipientId, onClose }: DeviceRegistrationQrDialogProps) {
  const { api } = useServices();
  const [location, setLocation] = useState<CameraLocation | null>(null);
  const [label, setLabel] = useState("");
  const [touched, setTouched] = useState(false);
  const [step, setStep] = useState<Step>({ kind: "form" });
  const [problem, setProblem] = useState<string | null>(null);
  const [pollFailed, setPollFailed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // 늦게 온 발급 응답이 새 발급을 덮지 않게 합니다.
  const issueSeq = useRef(0);
  // 서버 주소는 화면이 떠 있는 동안 바뀌지 않습니다.
  const [qrAllowed] = useState(() => canMakeRegistrationQr());

  const trimmed = label.trim();
  const locationError = touched && location === null ? "위치 라벨을 골라 주세요." : undefined;
  const labelError = touched && trimmed === "" ? "표시 이름을 입력해 주세요." : undefined;

  async function issue() {
    setTouched(true);
    if (!qrAllowed || location === null || trimmed === "") return;
    const seq = ++issueSeq.current;
    setProblem(null);
    setPollFailed(false);
    setStep({ kind: "issuing" });
    try {
      const issued = await api.issueDeviceRegistrationCode(recipientId, { location, label: trimmed });
      if (seq !== issueSeq.current) return;
      const qrText = registrationQrText(issued.code);
      if (qrText === null) {
        // 발급 응답이 QR 형식에 맞지 않는 드문 경우입니다. QR을 그리지 않습니다.
        setStep({ kind: "form" });
        setProblem("등록 QR을 만들 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
        return;
      }
      const serverNow = Date.parse(issued.serverTime);
      const expiresAtMs = Date.parse(issued.expiresAt);
      setNow(Date.now());
      setStep({
        kind: "issued",
        codeId: issued.codeId,
        qrText,
        expiresAtMs,
        totalMs: Math.max(1, expiresAtMs - serverNow),
        clockOffsetMs: serverNow - Date.now(),
      });
    } catch (error) {
      if (seq !== issueSeq.current) return;
      setStep({ kind: "form" });
      if (isForbidden(error)) setProblem("기기 등록 코드를 만들 권한이 없습니다.");
      else if (error instanceof ApiError && error.status === 404) setProblem("없는 대상자입니다.");
      else setProblem(error instanceof ApiError ? error.message : "서버에 연결할 수 없습니다. 잠시 뒤 다시 시도해 주세요.");
    }
  }

  const issuedCodeId = step.kind === "issued" ? step.codeId : null;

  // 3초마다 등록 여부를 묻습니다.
  useEffect(() => {
    if (issuedCodeId === null) return;
    let stopped = false;
    const timer = setInterval(() => {
      api.getDeviceRegistrationCodeStatus(issuedCodeId).then(
        (status) => {
          if (stopped) return;
          setPollFailed(false);
          if (status.status === "USED") {
            setStep((current) =>
              current.kind === "issued" && current.codeId === issuedCodeId
                ? { kind: "registered", location: status.device?.location ?? location ?? "OTHER", label: status.device?.label ?? trimmed }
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
  }, [api, issuedCodeId]);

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
  const summary = location ? `${LOCATION_LABEL[location]} · ${trimmed}` : trimmed;

  return (
    <Modal open onClose={onClose} title="기기 등록 QR" size="md">
      {problem ? <Alert tone="danger">{problem}</Alert> : null}

      {!qrAllowed ? (
        <div className="flex flex-col gap-4">
          <Alert tone="warning" title="이 주소에서는 등록 QR을 만들 수 없습니다">
            등록 QR에는 https 서버 주소만 넣을 수 있습니다. 지금 관리자 웹의 서버 주소가 https가 아니어서, 감지 폰이 서버에 닿지 못하거나 등록 코드가 암호화되지 않은 채 전송됩니다. https 주소의
            관리자 웹에서 다시 열어 주세요.
          </Alert>
          <div className="flex flex-wrap gap-2">
            <Button variant="tertiary" size="medium" onClick={onClose}>
              닫기
            </Button>
          </div>
        </div>
      ) : null}

      {qrAllowed && (step.kind === "form" || step.kind === "issuing") ? (
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void issue();
          }}
        >
          <p className="text-meta text-fg-subtle">기기마다 QR을 따로 만듭니다. QR에는 서버 주소와 1회용 등록 코드만 들어갑니다.</p>
          <ChoiceChips<CameraLocation> label="위치 라벨" options={LOCATION_OPTIONS} value={location} onChange={setLocation} disabled={busy} error={locationError} />
          <TextInput
            label="표시 이름"
            hint={`예: 안방. ${DEVICE_LABEL_MAX}자까지`}
            value={label}
            maxLength={DEVICE_LABEL_MAX}
            onChange={(e) => setLabel(e.target.value)}
            disabled={busy}
            error={labelError}
          />
          <div className="flex flex-wrap gap-2">
            <Button type="submit" size="medium" disabled={busy}>
              {busy ? "만드는 중" : "QR 만들기"}
            </Button>
            <Button type="button" variant="tertiary" size="medium" onClick={onClose} disabled={busy}>
              닫기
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
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" size="medium" onClick={() => void issue()}>
              새로 만들기
            </Button>
            <Button variant="tertiary" size="medium" onClick={onClose}>
              닫기
            </Button>
          </div>
        </div>
      ) : null}

      {step.kind === "expired" ? (
        <div className="flex flex-col gap-4">
          <Alert tone="warning" title="QR이 만료됐습니다">
            {summary} 기기를 등록하려면 QR을 새로 만드세요.
          </Alert>
          <div className="flex flex-wrap gap-2">
            <Button size="medium" onClick={() => void issue()}>
              새로 만들기
            </Button>
            <Button variant="tertiary" size="medium" onClick={onClose}>
              닫기
            </Button>
          </div>
        </div>
      ) : null}

      {step.kind === "registered" ? (
        <div className="flex flex-col gap-4">
          <Alert tone="success" title="등록 완료">
            {LOCATION_LABEL[step.location]} · {step.label} 기기가 등록됐습니다.
          </Alert>
          <div className="flex flex-wrap gap-2">
            <Button size="medium" onClick={onClose}>
              닫기
            </Button>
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
          </div>
        </div>
      ) : null}
    </Modal>
  );
}

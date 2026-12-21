import { Alert, Button } from "@ai-care/ui";
import { useEffect, useRef, useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { RegisterError, type RegisterFailure } from "../../recipientPhone/phoneSession.js";
import { cameraQrScanner, type QrScanner } from "../../recipientPhone/qrScanner.js";
import { usePhoneStatus, useRecipientPhoneSession } from "../../recipientPhone/RecipientPhoneProvider.js";
import { ROUTES } from "../../routes.js";

/** 실패 문구(05장 `RC-001`: 만료된 코드, 이미 쓴 코드, 서버 연결 실패). 나머지 둘은 QR을 잘못 찍은 경우입니다. */
const FAILURE_TEXT: Record<RegisterFailure, string> = {
  EXPIRED: "만료된 코드입니다. 담당자나 관리자에게 새 QR을 받아 주세요.",
  USED: "이미 사용한 코드입니다. 담당자나 관리자에게 새 QR을 받아 주세요.",
  UNREACHABLE: "서버에 연결할 수 없습니다. 연결을 확인하고 다시 찍어 주세요.",
  NOT_RECIPIENT_QR: "대상자 폰 등록용 QR이 아닙니다. 담당자나 관리자가 준 QR을 찍어 주세요.",
  OTHER_SERVER: "이 앱이 쓰는 서버의 QR이 아닙니다. 담당자나 관리자에게 확인해 주세요.",
};

export interface RecipientRegistrationProps {
  /** 시험에서 가짜로 바꿉니다. */
  scanner?: QrScanner;
}

/**
 * RC-001 대상자 등록(명세 05장, 02 F-AUTH-11, 이슈 #169). 대상자 폰에서 care-app을 처음 열면 보는 화면입니다.
 * 큰 글씨 안내와 QR 찍기. 로그인 ID와 비밀번호는 없고 등록 뒤에는 다시 묻지 않습니다. 성공하면 `RC-010`으로 갑니다.
 * 관리자가 연결을 끊으면 이 화면으로 돌아오며 "다시 등록이 필요합니다"를 보여 줍니다.
 */
export function RecipientRegistration({ scanner = cameraQrScanner }: RecipientRegistrationProps) {
  const phone = useRecipientPhoneSession();
  const status = usePhoneStatus();
  const videoRef = useRef<HTMLVideoElement>(null);
  const [scanning, setScanning] = useState(false);
  const [failure, setFailure] = useState<RegisterFailure | null>(null);
  const [cameraProblem, setCameraProblem] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  if (status === "registered") return <Navigate to={ROUTES.recipientHome} replace />;

  async function startScan() {
    const video = videoRef.current;
    if (!video || scanning) return;
    setFailure(null);
    setCameraProblem(false);
    const abort = new AbortController();
    abortRef.current = abort;
    setScanning(true);
    try {
      const text = await scanner.scan(video, abort.signal);
      if (text === null) return;
      await phone.register(text);
    } catch (error) {
      if (error instanceof RegisterError) setFailure(error.reason);
      else setCameraProblem(true);
    } finally {
      setScanning(false);
    }
  }

  const supported = scanner.isSupported();

  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-page p-4 text-center text-fg">
      <h1 className="text-big font-bold text-fg-strong">담당자나 관리자가 준 QR을 찍어 주세요</h1>
      {status === "revoked" ? <Alert tone="warning">다시 등록이 필요합니다.</Alert> : null}
      {failure ? <Alert tone="danger">{FAILURE_TEXT[failure]}</Alert> : null}
      {cameraProblem ? <Alert tone="danger">카메라를 열 수 없습니다. 카메라 권한을 확인해 주세요.</Alert> : null}
      {!supported ? <Alert tone="danger">이 폰에서는 QR을 읽을 수 없습니다. 담당자나 관리자에게 문의해 주세요.</Alert> : null}
      <video ref={videoRef} muted playsInline aria-label="카메라 화면" className={scanning ? "w-full max-w-md rounded-lg" : "hidden"} />
      <Button size="large" onClick={() => void startScan()} disabled={scanning || !supported}>
        {scanning ? "QR을 찾는 중" : "QR 찍기"}
      </Button>
      {/* 담당자·보호자가 로그인 화면에서 잘못 들어왔을 때 돌아가는 길(이슈 1074). 연결이 끊겨 돌아온 대상자 폰에는 두지 않습니다. */}
      {status !== "revoked" ? (
        <Link to={ROUTES.login} className="text-meta text-fg-subtle underline">
          담당자·보호자 로그인으로 돌아가기
        </Link>
      ) : null}
    </main>
  );
}

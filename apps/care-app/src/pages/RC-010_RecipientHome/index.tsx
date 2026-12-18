import { Alert, Button, ButtonLink } from "@ai-care/ui";
import { useEffect, useSyncExternalStore } from "react";
import { Navigate } from "react-router-dom";
import { CancelWindow } from "../../features/recipientHelp/CancelWindow.js";
import { cameraOffNotice } from "../../features/recipientHelp/cameraOff.js";
import { HoldButton } from "../../features/recipientHelp/HoldButton.js";
import { SelfCheckScreen } from "../../features/recipientHelp/SelfCheckScreen.js";
import { useHelpFlow } from "../../features/recipientHelp/useHelpFlow.js";
import { useSelfCheck } from "../../features/recipientHelp/useSelfCheck.js";
import { usePhoneStatus, useRecipientPhoneSession } from "../../recipientPhone/RecipientPhoneProvider.js";
import { ROUTES } from "../../routes.js";
import { useServices } from "../../session/SessionProvider.js";

/** 긴급 전화 번호(119). 이 번호는 설정 값이 아니라 전화 번호입니다. */
const EMERGENCY_TEL = "tel:119";

/**
 * RC-010 대상자 메인(명세 05장, 02 F-AUTH-11, 03 F-DET-05, 이슈 #169·#171). 등록한 대상자 폰이 앱을 켜면 여는 화면이고 로그인을 묻지 않습니다.
 * 열 때마다 `GET /recipient-devices/me`로 등록이 살아 있는지 보고, 관리자가 끊었으면(401 `DEVICE_TOKEN_REVOKED`) `RC-001`로 돌아갑니다.
 * 큰 "도움 요청" 버튼을 3초 길게 누르면 요청하고(`RC-011`에서 5초 취소), 낙상 때 `SELF_CHECK`가 오면 `RC-020`이 화면 전체를 덮습니다.
 * 이 화면에는 사건 목록·보고서·다른 대상자 정보가 없습니다(대상자 폰은 도움 요청과 본인 확인만, F-AUTH-11 6번).
 */
export function RecipientHome() {
  const phone = useRecipientPhoneSession();
  const status = usePhoneStatus();
  const { push, feedback } = useServices();
  const help = useHelpFlow(phone);
  const selfCheck = useSelfCheck(phone);
  const cameraOff = useSyncExternalStore(cameraOffNotice.subscribe, cameraOffNotice.get);
  const { open: openSelfCheck } = selfCheck;

  // 앱이 켜져 있을 때 오는 푸시: 본인 확인(`SELF_CHECK`)은 소리·진동과 함께 화면을 덮고, `DEVICE_OFFLINE`은 카메라 꺼짐 안내를 보입니다.
  useEffect(
    () =>
      push.subscribe((data) => {
        if (data.type === "SELF_CHECK" && data.incidentId) {
          feedback.alert();
          openSelfCheck(data.incidentId);
        } else if (data.type === "DEVICE_OFFLINE") {
          cameraOffNotice.show();
        }
      }),
    [push, feedback, openSelfCheck],
  );

  // 카메라 꺼짐 안내는 이 화면을 열었을 때만 보입니다. 앱이 뒤로 가면 지워 다음에 열 때는 보이지 않게 합니다.
  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === "hidden") cameraOffNotice.clear();
    };
    document.addEventListener("visibilitychange", onHidden);
    return () => document.removeEventListener("visibilitychange", onHidden);
  }, []);

  if (status !== "registered") return <Navigate to={ROUTES.recipientRegister} replace />;

  const { state } = help;
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-page p-4 text-center text-fg">
      {cameraOff ? (
        <Alert tone="warning">
          카메라가 꺼졌습니다. 충전기를 확인해 주세요
          <Button size="small" variant="tertiary" onClick={cameraOffNotice.clear}>
            닫기
          </Button>
        </Alert>
      ) : null}

      {state.kind === "idle" ? (
        <>
          <h1 className="text-big font-bold text-fg-strong">도움이 필요하면 버튼을 3초 동안 누르세요</h1>
          <HoldButton onComplete={help.submit} />
        </>
      ) : null}

      {state.kind === "sending" ? <p className="text-big font-bold text-fg-strong" role="status">도움 요청을 보내는 중입니다</p> : null}

      {state.kind === "unreachable" ? (
        <>
          <Alert tone="danger">연결되지 않습니다. 119에 직접 전화하세요.</Alert>
          <ButtonLink href={EMERGENCY_TEL} variant="danger" size="xlarge" block>
            119에 전화
          </ButtonLink>
          <Button variant="secondary" onClick={help.dismiss}>
            닫기
          </Button>
        </>
      ) : null}

      {state.kind === "countdown" ? <CancelWindow remainingSec={state.remainingSec} cancelFailed={state.cancelFailed} onCancel={help.cancel} /> : null}

      {state.kind === "cancelled" ? <p className="text-big font-bold text-fg-strong" role="status">취소했습니다</p> : null}

      {/* 접수 결과가 오기 전에는 "신고했습니다"를 보이지 않습니다(F-ESC-07). */}
      {state.kind === "waiting" ? <p className="text-big font-bold text-fg-strong" role="status">119 접수를 확인하고 있습니다</p> : null}

      {state.kind === "reported" ? (
        <>
          <p className="text-big font-bold text-fg-strong" role="status">119에 신고했습니다. 담당자와 보호자에게 알렸습니다.</p>
          <Button variant="secondary" onClick={help.dismiss}>
            확인
          </Button>
        </>
      ) : null}

      {state.kind === "callFailed" ? (
        <>
          <Alert tone="danger">119 접수에 실패했습니다. 119에 직접 전화하세요.</Alert>
          <ButtonLink href={EMERGENCY_TEL} variant="danger" size="xlarge" block>
            119에 전화
          </ButtonLink>
          <Button variant="secondary" onClick={help.dismiss}>
            닫기
          </Button>
        </>
      ) : null}

      {selfCheck.incidentId !== null ? <SelfCheckScreen answered={selfCheck.answered} replyFailed={selfCheck.replyFailed} onReply={selfCheck.reply} /> : null}
    </main>
  );
}

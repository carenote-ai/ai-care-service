import { Navigate } from "react-router-dom";
import { ROUTES } from "../../routes.js";
import { usePhoneStatus } from "../../recipientPhone/RecipientPhoneProvider.js";
import { useSession } from "../../session/SessionProvider.js";
import { StartScreen } from "./StartScreen.js";

/**
 * CM-001 시작: 등록한 대상자 폰이면 로그인 없이 `RC-010`으로, 연결이 끊긴 폰이면 `RC-001`로 갑니다(F-AUTH-11, #169).
 * 그 밖에는 저장된 세션이 유효하면 역할별 홈으로, 아니면 `CM-010`으로 갑니다.
 */
export function Start() {
  const phone = usePhoneStatus();
  const { status, destination } = useSession();
  if (phone === "registered") return <Navigate to={ROUTES.recipientHome} replace />;
  if (phone === "revoked") return <Navigate to={ROUTES.recipientRegister} replace />;
  if (status === "authenticated" && destination) return <Navigate to={destination} replace />;
  if (status === "anonymous") return <Navigate to={ROUTES.login} replace />;
  return <StartScreen />;
}

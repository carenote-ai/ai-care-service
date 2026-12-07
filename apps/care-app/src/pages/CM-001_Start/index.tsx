import { Navigate } from "react-router-dom";
import { ROUTES } from "../../routes.js";
import { useSession } from "../../session/SessionProvider.js";
import { StartScreen } from "./StartScreen.js";

/** CM-001 시작: 저장된 세션이 유효하면 역할별 홈으로, 아니면 `CM-010`으로 갑니다. */
export function Start() {
  const { status, destination } = useSession();
  if (status === "authenticated" && destination) return <Navigate to={destination} replace />;
  if (status === "anonymous") return <Navigate to={ROUTES.login} replace />;
  return <StartScreen />;
}

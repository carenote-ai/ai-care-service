import { Navigate, Outlet, useLocation } from "react-router-dom";
import { ROUTES } from "../routes.js";
import { useSession } from "../session/SessionProvider.js";
import { StartScreen } from "../pages/CM-001_Start/StartScreen.js";

/**
 * 로그인한 사람만 들어가는 화면의 문. 로그인이 풀렸으면 로그인 화면으로 보내면서 원래 화면을 넘겨 둡니다(5장 11).
 * 승인 대기·반려 계정은 `CM-030`만, 임시 비밀번호 계정은 `CM-011`만 볼 수 있습니다. 서버가 요청마다 권한을 다시 확인하므로 이 문은 편의일 뿐입니다.
 */
export function RequireAuth() {
  const { status, me, mustChangePassword, loggedOut } = useSession();
  const location = useLocation();
  if (status === "checking" || status === "unreachable") return <StartScreen />;
  // 직접 로그아웃한 경우에는 원래 화면을 넘기지 않습니다. 다음에 로그인하는 사람은 자기 갈 곳(홈 등)으로 갑니다.
  if (status === "anonymous" || !me) return <Navigate to={ROUTES.login} replace state={loggedOut ? null : { from: location }} />;
  if ((me.status === "PENDING" || me.status === "REJECTED") && location.pathname !== ROUTES.pendingApproval) {
    return <Navigate to={ROUTES.pendingApproval} replace />;
  }
  // 임시 비밀번호로 로그인했으면 새 비밀번호를 정하기 전에는 다른 화면으로 갈 수 없습니다(CM-011, 건너뛸 수 없음).
  if (mustChangePassword && location.pathname !== ROUTES.newPassword) {
    return <Navigate to={ROUTES.newPassword} replace />;
  }
  return <Outlet />;
}

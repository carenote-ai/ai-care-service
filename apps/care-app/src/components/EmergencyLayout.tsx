import { Outlet } from "react-router-dom";
import { EmergencyProvider } from "../features/emergency/EmergencyProvider.js";
import { useSession } from "../session/SessionProvider.js";

/**
 * 로그인한 화면 전체를 감싸 긴급 창(ST-010)을 띄웁니다. 사건을 볼 수 있는 계정(활성 담당자·보호자, 임시 비밀번호를 바꾼 뒤)만 연결하고,
 * 계정이 바뀌면 `key`로 상태를 새로 시작해 앞 계정의 카드가 남지 않게 합니다.
 */
export function EmergencyLayout() {
  const { me, mustChangePassword } = useSession();
  const enabled =
    me !== null && me.status === "ACTIVE" && !mustChangePassword && (me.role === "CARE_WORKER" || me.role === "SOCIAL_WORKER" || me.role === "GUARDIAN");
  return (
    <EmergencyProvider key={me?.id ?? "none"} enabled={enabled} isGuardian={me?.role === "GUARDIAN"}>
      <Outlet />
    </EmergencyProvider>
  );
}

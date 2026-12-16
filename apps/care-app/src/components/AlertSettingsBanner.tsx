import { Alert } from "@ai-care/ui";
import { Link } from "react-router-dom";
import { isNativeShell } from "../config/platform.js";
import { isStaff, notificationsOn } from "../permissions/steps.js";
import { usePermissions } from "../permissions/usePermissions.js";
import { ROUTES } from "../routes.js";
import { useSession } from "../session/SessionProvider.js";

/**
 * 홈 위쪽 경고(명세 `CM-040`·`CW-010` 1번). PC 브라우저는 권한 설정을 건너뛰므로 앱에서만 받는다고 알리고,
 * 앱에서는 알림 권한이 꺼졌거나 담당자의 절전 제외가 안 돼 있으면 경고를 계속 보여 줍니다.
 */
export function AlertSettingsBanner() {
  const { me } = useSession();
  const { status } = usePermissions();
  if (!isNativeShell() && status === null) return <Alert tone="info">긴급 알림은 앱에서만 받습니다.</Alert>;
  if (status === null || !me) return null;
  const off = !notificationsOn(status);
  const battery = isStaff(me.role) && !status.batteryExempt;
  if (!off && !battery) return null;
  return (
    <Alert tone="warning" title={off ? "긴급 알림을 받을 수 없습니다" : "긴급 알림이 늦을 수 있습니다"}>
      <p>{off ? "알림 권한이 꺼져 있습니다." : "절전 모드 제외가 설정되지 않았습니다."}</p>
      <Link className="underline" to={ROUTES.permissions}>
        권한 설정하기
      </Link>
    </Alert>
  );
}

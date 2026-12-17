import { useEffect } from "react";
import { ApiError } from "../api/index.js";
import { usePermissions } from "../permissions/usePermissions.js";
import { useServices, useSession } from "../session/SessionProvider.js";

/**
 * 앱을 열 때와 앞으로 돌아와 설정이 바뀌었을 때 알림 권한과 "긴급" 채널 상태를 서버에 알립니다(F-AUTH-06 5번). 화면은 없습니다.
 * 이 기기에 등록한 토큰이 없으면 아무것도 하지 않습니다.
 */
export function PushSettingsReporter() {
  const { api, permissions, pushTokenStore } = useServices();
  const { status: session, me } = useSession();
  const { status } = usePermissions();
  const signedIn = session === "authenticated" && me !== null;
  const notifications = status?.notifications;
  const emergencyChannel = status?.emergencyChannel;

  useEffect(() => {
    const report = () => {
      // 돌아온 직후에는 화면의 값이 아직 앞의 것일 수 있어 저장소의 지금 값을 읽습니다.
      const current = permissions?.snapshot();
      const pushTokenId = pushTokenStore.get();
      if (!signedIn || pushTokenId === null || !current) return;
      void api
        .updatePushToken(pushTokenId, { isNotificationEnabled: current.notifications, isEmergencyChannelEnabled: current.emergencyChannel })
        .catch((error: unknown) => {
          // 다른 계정의 토큰이 됐거나 지워진 경우: 다음 등록에서 새 ID를 받습니다.
          if (error instanceof ApiError && error.status === 404) pushTokenStore.clear();
        });
    };
    report();
    const onVisible = () => {
      // 다시 읽은 뒤에 보냅니다. 앞의 값을 먼저 보내면 늦게 닿아 새 값을 덮을 수 있습니다.
      if (document.visibilityState === "visible") void permissions?.refresh().then(report);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [api, permissions, pushTokenStore, signedIn, notifications, emergencyChannel]);

  return null;
}

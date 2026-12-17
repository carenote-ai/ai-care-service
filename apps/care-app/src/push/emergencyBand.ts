// 로그인 전 긴급 띠가 보일 사건(이슈 #127, 명세 02 F-AUTH-04 6번, 05장 `CM-010` 7번·`CM-091`, 보안 확인 전).
// 긴급 알림을 눌러 내장 화면(APK 안의 앱)이 열리면 네이티브가 주소 쿼리에 알림 ID·사건 ID를 실어 보냅니다(`readLaunchTap`).
// 띠는 그 알림의 확인 토큰(`ackToken`)으로 서버에서 가린 이름과 사건 시각을 받습니다. 토큰은 주소·인텐트에 싣지 않고
// 네이티브 저장소(`AckTokenStore`)에서 `CareEmergencyBand` 플러그인으로 꺼냅니다.
import type { NotificationTap } from "./types.js";

export interface EmergencyBandTarget {
  notificationId: string;
  incidentId: string;
  /** 그 알림의 `ackToken`. 없거나 꺼내지 못하면 `null`이고, 그러면 띠를 보이지 않습니다. */
  ackToken(): Promise<string | null>;
}

interface CareEmergencyBandPlugin {
  ackToken(options: { notificationId: string }): Promise<{ value: string | null }>;
}

let loaded: Promise<CareEmergencyBandPlugin> | null = null;
function plugin(): Promise<CareEmergencyBandPlugin> {
  return (loaded ??= import("@capacitor/core").then(({ registerPlugin }) => registerPlugin<CareEmergencyBandPlugin>("CareEmergencyBand")));
}

/** 네이티브 저장소에서 그 알림의 `ackToken`을 꺼냅니다. 실패하면 `null`입니다. 값을 로그에 남기지 않습니다. */
export async function loadNativeAckToken(notificationId: string): Promise<string | null> {
  try {
    const { value } = await (await plugin()).ackToken({ notificationId });
    return typeof value === "string" && value !== "" ? value : null;
  } catch {
    return null;
  }
}

/** 알림 누름이 사건 알림이면 띠를 보일 사건으로 바꿉니다. 문서 추출 알림이나 누름이 없으면 `null`입니다. */
export function emergencyBandTarget(
  tap: NotificationTap | null,
  loadAckToken: (notificationId: string) => Promise<string | null> = loadNativeAckToken,
): EmergencyBandTarget | null {
  if (!tap || !("incidentId" in tap)) return null;
  const { notificationId, incidentId } = tap;
  return { notificationId, incidentId, ackToken: () => loadAckToken(notificationId) };
}

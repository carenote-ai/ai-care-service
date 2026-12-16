// 대상자 상세(ST-040) 기기 탭의 글자 (명세 05장 ST-040, 02 F-DEV-04·F-DEV-06 4번, 이슈 #121).
// 판정은 서버(`health`)가 하고 화면은 이름만 붙입니다. 이름은 관리자 웹 `AD-050`과 같게 둡니다.
import type { DeviceOfflineReason, DeviceStatusView, DeviceWarningKind } from "@ai-care/contracts";

/** 끊김의 이유. 연결 표시는 이유와 상관없이 "주의"입니다(F-DEV-04 4번). */
export const OFFLINE_REASON_LABEL: Record<DeviceOfflineReason, string> = {
  NO_HEARTBEAT: "끊김",
  CAMERA_FAILED: "카메라 오류",
  AUTH_FAILED: "인증 실패",
};

export const WARNING_LABEL: Record<DeviceWarningKind, string> = {
  LOW_BATTERY: "배터리 부족",
  HIGH_TEMPERATURE: "온도 높음",
  TOO_DARK: "감지 불가(어두움)",
  CLOCK_SKEW: "시계 틀림",
  OFFLINE_ESCALATED: "오래 끊김",
  FALL_EVENT_REJECTED: "낙상 기록 거부",
  CONFIG_STALE: "설정 오래됨",
  APP_VERSION_BELOW_MIN: "최소 버전 미달",
};

/** 배터리 잔량과 충전 여부. 첫 heartbeat 전이면 "없음". */
export function batteryText({ lastBatteryPct, lastIsCharging }: Pick<DeviceStatusView, "lastBatteryPct" | "lastIsCharging">): string {
  if (lastBatteryPct === null) return "없음";
  const pct = `${Math.round(lastBatteryPct)}%`;
  if (lastIsCharging === null) return pct;
  return `${pct} · ${lastIsCharging ? "충전 중" : "충전 안 함"}`;
}

// 기기 상태(`health`) 칸의 글 (`AD-050`, 명세 02 F-DEV-04, 이슈 #121).
// 판정은 서버가 합니다(`packages/shared/devices`의 `evaluateDeviceStatus`). 여기서는 받은 값에 단위와 이름만 붙이고,
// 기준값(끊김 시간, 배터리 하한 등)으로 다시 계산하지 않습니다.
import type { DeviceStatusView } from "@ai-care/contracts";
import { DEVICE_WARNING_LABEL } from "./labels.js";

/** 값이 없을 때(첫 heartbeat 전 등) 칸에 넣는 글. 다른 관리자 표와 같습니다. */
export const NO_VALUE = "-";

/** 배터리 잔량과 충전 여부. 충전 여부를 모르면 잔량만 보여 줍니다. */
export function batteryText(health: Pick<DeviceStatusView, "lastBatteryPct" | "lastIsCharging">): string {
  if (health.lastBatteryPct === null) return NO_VALUE;
  const pct = `${Math.round(health.lastBatteryPct)}%`;
  if (health.lastIsCharging === null) return pct;
  return `${pct} · ${health.lastIsCharging ? "충전 중" : "충전 안 함"}`;
}

/** 기기 온도(℃). 소수 첫째 자리까지 보여 줍니다. */
export function temperatureText(value: number | null): string {
  return value === null ? NO_VALUE : `${Math.round(value * 10) / 10}℃`;
}

/** 실제 추론 fps. 소수 첫째 자리까지 보여 줍니다. */
export function fpsText(value: number | null): string {
  return value === null ? NO_VALUE : String(Math.round(value * 10) / 10);
}

/** 경고 이름 목록. 서버가 준 순서를 그대로 따릅니다. */
export function warningLabels(warnings: DeviceStatusView["warnings"]): string[] {
  return warnings.map((kind) => DEVICE_WARNING_LABEL[kind]);
}

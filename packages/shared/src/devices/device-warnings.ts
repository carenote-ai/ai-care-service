import { compareAppVersion, parseAppVersion, type DeviceStatusView, type DeviceWarningKind } from "@ai-care/contracts";
import type { DetectionConfig } from "../config/schema.js";

// 기기 상태 판정 (명세 02 F-DEV-04, F-DEV-06 4번, 이슈 #99 할 일 2·5). 순수 계산이라 DB 없이 시험합니다.
// 기기 목록 API(#94)와 기기 상태 화면(#121)이 같은 함수의 답을 그대로 줍니다(화면에서 상태를 계산하지 않음).
// 시각은 모두 DB 시각입니다. 기기가 보낸 시각은 `clockSkewSec`(기기 시각 − 서버 시각)로만 들어옵니다.

/**
 * `devices.warnings`(jsonb)에 서버가 남기는 상태 표시. 값은 처음 그렇게 된 시각(ISO)입니다.
 * 앞의 둘은 감지 이벤트 처리(F-DET-03)가 남기고, 나머지는 heartbeat 처리가 남기고 지웁니다.
 */
export const DEVICE_STATE_KEYS = {
  FALL_EVENT_REJECTED: "FALL_EVENT_REJECTED",
  CONFIG_STALE: "CONFIG_STALE",
  /** 감지 불가(어두움)가 이어진 시작 시각. `device.dark_warn_min`을 넘으면 경고 */
  TOO_DARK_SINCE: "TOO_DARK",
  /** 카메라 실패가 실린 heartbeat가 이어진 시작 시각. 끊김과 같게 다룹니다(10번) */
  CAMERA_FAILED_SINCE: "CAMERA_FAILED",
  /** 최소 앱 버전 미달로 바뀐 때. 운영 알림을 한 번만 보내려고 남깁니다(G-32) */
  APP_VERSION_BELOW_MIN: "APP_VERSION_BELOW_MIN",
} as const;

export type DeviceWarningsJson = Record<string, string>;

/** 기기 한 대의 상태를 판정하는 데 필요한 `devices` 칼럼 */
export interface DeviceStatusFacts {
  status: string;
  appVersion: string;
  lastHeartbeatAt: Date | null;
  lastBatteryPct: number | null;
  lastIsCharging: boolean | null;
  lastTemperatureC: number | null;
  lastActualFps: number | null;
  lastMotionAt: Date | null;
  clockSkewSec: number | null;
  offlineSince: Date | null;
  authFailedAt: Date | null;
  warnings: unknown;
}

export type DeviceStatusConfig = Pick<DetectionConfig["device"], "offline_threshold_sec" | "offline_escalate_min" | "low_battery_pct" | "high_temp_c" | "dark_warn_min" | "clock_skew_max_sec" | "min_supported_app_version">;

/** jsonb 값을 `키 → 시각 문자열` 모양으로만 읽습니다. 모양이 다른 값은 버립니다. */
export function readWarningsJson(value: unknown): DeviceWarningsJson {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

/** 최소 지원 버전 설정이 있고 기기의 앱 버전이 그보다 낮으면 true. 형식이 아닌 앱 버전은 견주지 못해 false(F-DEV-06 4번) */
export function isBelowMinAppVersion(appVersion: string, minSupported: string | null): boolean {
  const min = parseAppVersion(minSupported);
  const current = parseAppVersion(appVersion);
  return min !== null && current !== null && compareAppVersion(current, min) < 0;
}

/** 첫 heartbeat 전의 기기는 끊김입니다(F-RCP-03 5번). 켜진 직후 유예는 부르는 쪽(감지 작업)이 정합니다. */
export function isHeartbeatStale(lastHeartbeatAt: Date | null, now: Date, thresholdSec: number): boolean {
  return lastHeartbeatAt === null || now.getTime() - lastHeartbeatAt.getTime() >= thresholdSec * 1000;
}

export function evaluateDeviceStatus(facts: DeviceStatusFacts, config: DeviceStatusConfig, now: Date): DeviceStatusView {
  const state = readWarningsJson(facts.warnings);
  const isCameraFailed = DEVICE_STATE_KEYS.CAMERA_FAILED_SINCE in state;
  const isOffline = isHeartbeatStale(facts.lastHeartbeatAt, now, config.offline_threshold_sec) || isCameraFailed;

  let offlineReason: DeviceStatusView["offlineReason"] = null;
  if (isOffline) {
    // 인증 실패로 heartbeat가 거부되는 중이면 그 이유를 먼저 보여 줍니다(회의1202 27번, 보안 확인 전).
    offlineReason = facts.authFailedAt !== null ? "AUTH_FAILED" : isCameraFailed && !isHeartbeatStale(facts.lastHeartbeatAt, now, config.offline_threshold_sec) ? "CAMERA_FAILED" : "NO_HEARTBEAT";
  }
  const offlineSince = isOffline ? (facts.offlineSince ?? facts.lastHeartbeatAt) : null;

  const warnings: DeviceWarningKind[] = [];
  if (facts.lastBatteryPct !== null && facts.lastBatteryPct < config.low_battery_pct && facts.lastIsCharging === false) {
    warnings.push("LOW_BATTERY");
  }
  if (facts.lastTemperatureC !== null && facts.lastTemperatureC >= config.high_temp_c) {
    warnings.push("HIGH_TEMPERATURE");
  }
  const darkSince = state[DEVICE_STATE_KEYS.TOO_DARK_SINCE];
  if (darkSince !== undefined && now.getTime() - new Date(darkSince).getTime() > config.dark_warn_min * 60_000) {
    warnings.push("TOO_DARK");
  }
  if (facts.clockSkewSec !== null && Math.abs(facts.clockSkewSec) > config.clock_skew_max_sec) {
    warnings.push("CLOCK_SKEW");
  }
  if (offlineSince !== null && now.getTime() - offlineSince.getTime() >= config.offline_escalate_min * 60_000) {
    warnings.push("OFFLINE_ESCALATED");
  }
  if (DEVICE_STATE_KEYS.FALL_EVENT_REJECTED in state) {
    warnings.push("FALL_EVENT_REJECTED");
  }
  if (DEVICE_STATE_KEYS.CONFIG_STALE in state) {
    warnings.push("CONFIG_STALE");
  }
  if (isBelowMinAppVersion(facts.appVersion, config.min_supported_app_version)) {
    warnings.push("APP_VERSION_BELOW_MIN");
  }

  return {
    connection: isOffline ? "OFFLINE" : "ONLINE",
    offlineReason,
    offlineSince: offlineSince?.toISOString() ?? null,
    lastHeartbeatAt: facts.lastHeartbeatAt?.toISOString() ?? null,
    lastBatteryPct: facts.lastBatteryPct,
    lastIsCharging: facts.lastIsCharging,
    lastTemperatureC: facts.lastTemperatureC,
    lastActualFps: facts.lastActualFps,
    lastMotionAt: facts.lastMotionAt?.toISOString() ?? null,
    appVersion: facts.appVersion,
    warnings,
  };
}

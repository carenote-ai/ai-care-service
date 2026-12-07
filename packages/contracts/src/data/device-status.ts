// 기기 상태 조회 응답의 `status` (명세 02 F-DEV-04, 05장 `AD-050`·`ST-040` 기기 탭, 이슈 #99).
// `GET /devices`(관리자)와 `GET /recipients/{recipientId}/devices`(담당자)가 기기마다 이 값을 줍니다. 두 경로는 #94가 만들고
// 이 값은 #99가 채웁니다. 판정은 서버가 하고 화면은 그대로 보여 줍니다(#121).
import { z } from "zod";
import { DateTime } from "../common.js";

/** 온라인 여부. 첫 heartbeat 전의 기기는 끊김으로 봅니다(F-RCP-03 5번). */
export const DeviceConnectionState = z.enum(["ONLINE", "OFFLINE"]);
export type DeviceConnectionState = z.infer<typeof DeviceConnectionState>;

/**
 * 끊김의 이유. 끊김이 아니면 `null`.
 * `NO_HEARTBEAT` heartbeat가 오지 않음, `CAMERA_FAILED` heartbeat는 오지만 카메라를 열지 못함(끊김과 같게 다룸),
 * `AUTH_FAILED` 폐기가 아닌 인증 실패로 거부되는 중(보안 확인 전, 회의1202 27번).
 */
export const DeviceOfflineReason = z.enum(["NO_HEARTBEAT", "CAMERA_FAILED", "AUTH_FAILED"]);
export type DeviceOfflineReason = z.infer<typeof DeviceOfflineReason>;

/**
 * 기기 목록의 경고(F-DEV-04, F-DEV-06 4번). 값의 이유는 `device.*` 설정 키가 정합니다.
 * `LOW_BATTERY` 배터리 `device.low_battery_pct` 미만이면서 충전 중이 아님, `HIGH_TEMPERATURE` 온도 `device.high_temp_c` 이상,
 * `TOO_DARK` 감지 불가(어두움)가 `device.dark_warn_min`을 넘어 이어짐, `CLOCK_SKEW` 기기 시각 차이가 `device.clock_skew_max_sec` 초과,
 * `OFFLINE_ESCALATED` 끊김이 `device.offline_escalate_min`을 넘음, `FALL_EVENT_REJECTED` 낙상 기록 거부(F-DET-03),
 * `CONFIG_STALE` 설정 오래됨(F-DET-03), `APP_VERSION_BELOW_MIN` 최소 지원 앱 버전 미달.
 */
export const DeviceWarningKind = z.enum([
  "LOW_BATTERY",
  "HIGH_TEMPERATURE",
  "TOO_DARK",
  "CLOCK_SKEW",
  "OFFLINE_ESCALATED",
  "FALL_EVENT_REJECTED",
  "CONFIG_STALE",
  "APP_VERSION_BELOW_MIN",
]);
export type DeviceWarningKind = z.infer<typeof DeviceWarningKind>;

export const DeviceStatusView = z.looseObject({
  connection: DeviceConnectionState,
  offlineReason: DeviceOfflineReason.nullable(),
  /** 끊김 시작 시각. 서버가 꺼지기 전에 정상이던 기기는 마지막 신호 시각입니다. 온라인이면 `null` */
  offlineSince: DateTime.nullable(),
  /** 마지막 heartbeat를 받은 시각. 첫 heartbeat 전이면 `null` */
  lastHeartbeatAt: DateTime.nullable(),
  /** 마지막 신호 때의 값. 끊긴 기기는 이 값을 함께 보여 줍니다. */
  lastBatteryPct: z.number().nullable(),
  lastIsCharging: z.boolean().nullable(),
  lastTemperatureC: z.number().nullable(),
  lastActualFps: z.number().nullable(),
  /** 기기별 마지막 움직임 시각. 대상자의 최근 활동은 그중 가장 최근 값입니다. */
  lastMotionAt: DateTime.nullable(),
  appVersion: z.string(),
  warnings: z.array(DeviceWarningKind),
});
export type DeviceStatusView = z.infer<typeof DeviceStatusView>;

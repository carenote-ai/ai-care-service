// 7장 4-3 기기.
import { CameraLocation, DeviceStatus } from "@ai-care/contracts";
import { boolean, integer, jsonb, numeric, pgTable, real, text, unique, uuid } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";
import { baseColumns, ts, values } from "./columns.js";
import { recipients } from "./recipients.js";

export const devices = pgTable("devices", {
  ...baseColumns(),
  recipientId: uuid("recipient_id")
    .notNull()
    .references(() => recipients.id),
  location: text("location", { enum: values(CameraLocation) }).notNull(),
  /** 표시 이름(예: "안방") */
  label: text("label").notNull(),
  status: text("status", { enum: values(DeviceStatus) }).notNull(),
  /** 발급한 기기 토큰의 식별자. 폐기 확인에 씀 */
  tokenId: text("token_id").notNull(),
  revokedAt: ts("revoked_at"),
  /** 바닥 기준선 (0~1) */
  floorLineY: numeric("floor_line_y"),
  /** 데모 모드 허용 (F-DET-08). 시뮬레이터 기기와 테스트 표시에 씀 */
  isDemoModeAllowed: boolean("is_demo_mode_allowed").notNull().default(false),
  /**
   * 이벤트 시뮬레이터 전용 기기(7장 4-3, 부록 B 294번). 관리자 모의 낙상(F-ADM-05)이 고를 수 있는 기기를 가립니다.
   * 바꾸는 API는 없습니다. 시드가 새 DB에 참으로 넣고, 이미 시드가 들어간 DB는 마이그레이션 `202612092330_mock_fall`이 시드 고정 ID 행을 참으로 바꿉니다.
   */
  isSimulator: boolean("is_simulator").notNull().default(false),
  appVersion: text("app_version").notNull(),
  /** 감지 폰의 FCM 토큰(`CHECK_STATE`를 보낼 곳). 로그에 남기지 않음 */
  fcmToken: text("fcm_token"),
  /** 아래 `last_*`는 첫 heartbeat 전에는 비어 있습니다. */
  lastHeartbeatAt: ts("last_heartbeat_at"),
  lastBatteryPct: real("last_battery_pct"),
  lastIsCharging: boolean("last_is_charging"),
  lastTemperatureC: real("last_temperature_c"),
  lastActualFps: real("last_actual_fps"),
  lastMotionAt: ts("last_motion_at"),
  isTooDark: boolean("is_too_dark").notNull().default(false),
  clockSkewSec: integer("clock_skew_sec"),
  offlineSince: ts("offline_since"),
  /** 보낸 끊김 알림의 단계(3분, 30분, 하루). 값의 이름은 명세에 없어 이 컬럼을 쓰는 이슈가 정합니다. */
  offlineNoticeStage: text("offline_notice_stage"),
  offlineNotifiedAt: ts("offline_notified_at"),
  authFailedAt: ts("auth_failed_at"),
  pendingEventCount: integer("pending_event_count").notNull().default(0),
  /** 키: `FALL_EVENT_REJECTED`, `CONFIG_STALE` 등 경고와 시각 (부록 B 242번) */
  warnings: jsonb("warnings").notNull().default({}),
});

export const deviceRegistrationCodes = pgTable("device_registration_codes", {
  ...baseColumns(),
  recipientId: uuid("recipient_id")
    .notNull()
    .references(() => recipients.id),
  location: text("location", { enum: values(CameraLocation) }).notNull(),
  label: text("label").notNull(),
  codeHash: text("code_hash").notNull(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  deviceId: uuid("device_id").references(() => devices.id),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => users.id),
});

/** heartbeat 이력. 30일이 지나면 정기 작업(#153)이 지웁니다. */
export const deviceHeartbeats = pgTable("device_heartbeats", {
  ...baseColumns(),
  deviceId: uuid("device_id")
    .notNull()
    .references(() => devices.id),
  receivedAt: ts("received_at").notNull(),
  batteryPct: real("battery_pct").notNull(),
  isCharging: boolean("is_charging").notNull(),
  /** 기기가 온도를 주지 못하면 null (계약 `HeartbeatPayload.temperatureC`) */
  temperatureC: real("temperature_c"),
  actualFps: real("actual_fps").notNull(),
  isCameraOk: boolean("is_camera_ok").notNull(),
  isWsConnected: boolean("is_ws_connected").notNull(),
  isTooDark: boolean("is_too_dark").notNull(),
});

/** 1시간 활동 요약. `buckets`는 1분 단위 60개. */
export const activityBatches = pgTable(
  "activity_batches",
  {
    ...baseColumns(),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => devices.id),
    recipientId: uuid("recipient_id")
      .notNull()
      .references(() => recipients.id),
    hourStart: ts("hour_start").notNull(),
    buckets: jsonb("buckets").notNull(),
    cancelledFallCandidates: integer("cancelled_fall_candidates").notNull().default(0),
  },
  (t) => [unique("activity_batches_device_id_hour_start_key").on(t.deviceId, t.hourStart)],
);

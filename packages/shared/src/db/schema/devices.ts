// 7장 4-3 기기.
import { CameraLocation, DetectionProfile, DeviceStatus, FallSensitivityPreset } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, numeric, pgTable, real, text, unique, uuid } from "drizzle-orm/pg-core";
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

/**
 * 규칙이 놓친 낙상의 섀도 모델 기록 전용 메시지 `SHADOW_FALL_RECORD` 한 건 (07장 4-3, 03 F-DET-02, 06장 3-1, 부록 B 320번, #612).
 * `[제안]`, 보안 확인 전. 받은 지 `shadow.record_keep_day`일이 지나면 보존 정리가 지웁니다(7장 6).
 * 기록용입니다. 경보, 의심 점수, 사건 생성·병합, 119, 서버 재계산, 화면·API 응답은 이 표를 읽지 않습니다.
 * 좌표·특징값·의심 점수 칸은 두지 않습니다.
 */
export const shadowFallRecords = pgTable(
  "shadow_fall_records",
  {
    ...baseColumns(),
    /** 감지 앱이 만든 이벤트 ID. 재전송 때 중복 방지 */
    eventId: uuid("event_id").notNull(),
    deviceId: uuid("device_id")
      .notNull()
      .references(() => devices.id),
    /** 보낸 때 기기의 대상자 */
    recipientId: uuid("recipient_id")
      .notNull()
      .references(() => recipients.id),
    /** 모델 점수가 기준을 넘은 때(감지 폰 시각, `payload.exceededAt`) */
    exceededAt: ts("exceeded_at").notNull(),
    /** 감지 폰이 보낸 때(감지 폰 시각) */
    sentAt: ts("sent_at").notNull(),
    /** 서버가 받은 때(DB 시각). 보존 정리의 기준 */
    receivedAt: ts("received_at").notNull(),
    /** `shadowModel.version` */
    modelVersion: text("model_version").notNull(),
    /** `shadowModel.score` 0~1 */
    score: numeric("score", { precision: 4, scale: 3, mode: "number" }).notNull(),
    /** 보낼 때의 설정 버전 */
    configVersion: text("config_version").notNull(),
  },
  (t) => [
    unique("shadow_fall_records_event_id_key").on(t.eventId),
    check("shadow_fall_records_score_range_check", sql`score >= 0 AND score <= 1`),
    index("shadow_fall_records_device_id_received_at_idx").on(t.deviceId, t.receivedAt),
  ],
);

/**
 * 감지 설정 버전 보관 (02 F-DEV-06 2번, 03 F-DET-03 5번, 이슈 #95). 표 이름과 칸은 07장에 없어 `[제안]`입니다.
 * API가 켜질 때와 관리자가 낙상 감지 민감도를 바꿀 때(#673) 그 버전의 감지 값(`GET /devices/{deviceId}/config`의 `detection`과 같은 값,
 * 설정 파일의 키 이름)을 넣습니다. 서버 최종 확인은 지금·직전 버전을 먼저 보고, 없으면 이 표에 보관한 어느 버전이든 찾습니다(부록 B 327번).
 */
export const detectionConfigVersions = pgTable(
  "detection_config_versions",
  {
    ...baseColumns(),
    /** 감지 값으로 만든 설정 버전(감지 이벤트의 `configVersion`) */
    configVersion: text("config_version").notNull(),
    profile: text("profile", { enum: values(DetectionProfile) }).notNull(),
    /** 그 버전의 감지 값. `{ 구역: { 키: 값 } }`, 키는 설정 파일 이름 그대로 */
    values: jsonb("values").notNull(),
    /** 이 버전으로 서버가 마지막으로 켜진 때(DB 시각) */
    activatedAt: ts("activated_at").notNull(),
  },
  (t) => [
    unique("detection_config_versions_config_version_key").on(t.configVersion),
    check("detection_config_versions_profile_check", sql`profile IN ('operation', 'demo')`),
  ],
);

/**
 * 관리자가 고른 낙상 감지 민감도 묶음 (07장 4-8, 02 F-ADM-04, 부록 B 327번, #673). 표 이름과 칸은 명세 `[제안]`입니다.
 * 한 줄만 둡니다: `singleton`이 늘 참이고 유일하므로 두 번째 줄은 넣을 수 없습니다(한 줄로 막는 방법은 #673에서 정함).
 * 줄이 없으면 처음 값(`fall_sensitivity.default_preset`)을 씁니다. 묶음 이름만 두고 값은 `config/detection.yaml`에 있습니다.
 * 바꾼 이력은 감사 로그 `ADMIN_FALL_SENSITIVITY_CHANGED`에 있습니다.
 */
export const fallSensitivitySettings = pgTable(
  "fall_sensitivity_settings",
  {
    ...baseColumns(),
    /** 한 줄 표시. 늘 참 */
    singleton: boolean("singleton").notNull().default(true),
    preset: text("preset", { enum: values(FallSensitivityPreset) }).notNull(),
    /** 마지막으로 바꾼 관리자 */
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => users.id),
  },
  (t) => [
    unique("fall_sensitivity_settings_singleton_key").on(t.singleton),
    check("fall_sensitivity_settings_singleton_check", sql`singleton`),
    check("fall_sensitivity_settings_preset_check", sql`preset IN ('sit', 'high', 'normal', 'low')`),
  ],
);

/**
 * 대상자 폰 (7장 4-2, F-AUTH-11, #169). 로그인 유지 기간 없이 관리자가 끊을 때까지 씁니다(보안 확인 전).
 * `token_id`는 발급한 토큰의 식별자이고 요청마다 `revoked_at`과 함께 DB에서 봅니다.
 */
export const recipientDevices = pgTable(
  "recipient_devices",
  {
    ...baseColumns(),
    recipientId: uuid("recipient_id")
      .notNull()
      .references(() => recipients.id),
    tokenId: text("token_id").notNull().unique("recipient_devices_token_id_key"),
    registeredAt: ts("registered_at").notNull().defaultNow(),
    revokedAt: ts("revoked_at"),
    revokedBy: uuid("revoked_by").references(() => users.id),
    appVersion: text("app_version").notNull(),
    lastSeenAt: ts("last_seen_at"),
  },
  (t) => [index("recipient_devices_recipient_id_idx").on(t.recipientId, t.createdAt.desc(), t.id.desc())],
);

/** 대상자 폰 등록 코드(QR). 원문은 저장하지 않고 해시만 둡니다. */
export const recipientRegistrationCodes = pgTable(
  "recipient_registration_codes",
  {
    ...baseColumns(),
    recipientId: uuid("recipient_id")
      .notNull()
      .references(() => recipients.id),
    codeHash: text("code_hash").notNull(),
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    recipientDeviceId: uuid("recipient_device_id").references(() => recipientDevices.id),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
  },
  (t) => [index("recipient_registration_codes_code_hash_idx").on(t.codeHash)],
);

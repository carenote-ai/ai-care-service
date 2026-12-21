// 7장 4-1 계정, 4-2의 기관.
import { Role, UserStatus } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, type AnyPgColumn, pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import { baseColumns, ts, values } from "./columns.js";

export const agencies = pgTable("agencies", {
  ...baseColumns(),
  sido: text("sido").notNull(),
  sigungu: text("sigungu").notNull(),
  name: text("name").notNull(),
  /** 기관용 보고서 수신 주소 */
  reportEmail: text("report_email").notNull(),
  phone: text("phone").notNull(),
});

export const users = pgTable("users", {
  ...baseColumns(),
  loginId: text("login_id").notNull().unique("users_login_id_key"),
  /** argon2id 해시. `packages/shared`의 `hashPassword`·`verifyPassword`만 씁니다 (부록 B 238번). */
  passwordHash: text("password_hash").notNull(),
  name: text("name").notNull(),
  /** 암호화 (`purpose=phone`) */
  phoneEnc: text("phone_enc").notNull(),
  /** 대상자(`RECIPIENT`)는 이 표에 두지 않습니다. */
  role: text("role", { enum: values(Role) }).notNull(),
  status: text("status", { enum: values(UserStatus) }).notNull(),
  /** 보호자·관리자는 null */
  agencyId: uuid("agency_id").references(() => agencies.id),
  /** 암호화 (`purpose=email`). 관리자는 필수 */
  emailEnc: text("email_enc"),
  rejectedReason: text("rejected_reason"),
  approvedBy: uuid("approved_by").references((): AnyPgColumn => users.id),
  approvedAt: ts("approved_at"),
  failedLoginCount: integer("failed_login_count").notNull().default(0),
  lockedUntil: ts("locked_until"),
  termsVersion: text("terms_version").notNull(),
  termsAgreedAt: ts("terms_agreed_at").notNull(),
  mustChangePassword: boolean("must_change_password").notNull().default(false),
  lastSeenAt: ts("last_seen_at"),
  deletedAt: ts("deleted_at"),
});

/** 관리자 로그인 인증번호. 원문은 저장하지 않습니다 (F-AUTH-10). */
export const loginChallenges = pgTable("login_challenges", {
  ...baseColumns(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  codeHash: text("code_hash").notNull(),
  expiresAt: ts("expires_at").notNull(),
  attemptCount: integer("attempt_count").notNull().default(0),
  sentAt: ts("sent_at").notNull(),
  consumedAt: ts("consumed_at"),
});

/**
 * 관리자 1회용 백업 코드 (F-AUTH-12, 7장 4-1, #172). 원문은 저장하지 않고 계정 번호를 섞은 해시만 둡니다.
 * 다시 발급하면 이전 회차(`batch_no`)의 남은 코드에 `revoked_at`을 적고, 쓴 코드에는 `used_at`을 적습니다. 행은 지우지 않습니다.
 */
export const adminBackupCodes = pgTable(
  "admin_backup_codes",
  {
    ...baseColumns(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    codeHash: text("code_hash").notNull(),
    batchNo: integer("batch_no").notNull(),
    usedAt: ts("used_at"),
    revokedAt: ts("revoked_at"),
  },
  (t) => [unique("admin_backup_codes_user_id_code_hash_key").on(t.userId, t.codeHash), check("admin_backup_codes_batch_no_check", sql`batch_no > 0`)],
);

/**
 * 갱신 토큰 (F-AUTH-04 3번, 부록 B 335번). 갱신할 때마다 새 행을 만들고 직전 행에 `rotated_at`을 적습니다.
 * `session_id`는 로그인 한 번에서 이어진 행들(세션 묶음)이 같이 쓰고, `session_started_at`은 그 로그인 시각입니다.
 * 바뀐 행은 `revoked_at`이 비어 있어도 쓸 수 없습니다(유예 시간 안의 재시도만 새 접근 토큰을 받음). 바뀐 행의 `expires_at`은
 * 묶음의 마지막 행보다 늦지 않으므로, 바뀐 행이 살아 있으면 그 묶음의 마지막 행도 살아 있습니다(만료 알림·수신 가능 집계가 그대로 맞음).
 */
export const refreshTokens = pgTable(
  "refresh_tokens",
  {
    ...baseColumns(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    tokenHash: text("token_hash").notNull(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    sessionId: uuid("session_id").notNull().defaultRandom(),
    sessionStartedAt: ts("session_started_at").notNull().defaultNow(),
    rotatedAt: ts("rotated_at"),
  },
  (t) => [index("refresh_tokens_token_hash_idx").on(t.tokenHash), index("refresh_tokens_session_id_idx").on(t.sessionId)],
);

/**
 * FCM 토큰. `user_id`와 `recipient_device_id` 가운데 하나만 채웁니다.
 * `recipient_device_id`의 외래 키는 마이그레이션 `202612171810_recipient_devices`가 넣습니다(#169).
 */
export const pushTokens = pgTable(
  "push_tokens",
  {
    ...baseColumns(),
    userId: uuid("user_id").references(() => users.id),
    recipientDeviceId: uuid("recipient_device_id"),
    fcmToken: text("fcm_token").notNull().unique("push_tokens_fcm_token_key"),
    platform: text("platform").notNull(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    /** 앱이 보고한 알림 설정 (회의1202 44번). 등록할 때 함께 받습니다. */
    isNotificationEnabled: boolean("is_notification_enabled").notNull(),
    isEmergencyChannelEnabled: boolean("is_emergency_channel_enabled").notNull(),
    settingsReportedAt: ts("settings_reported_at"),
  },
  () => [check("push_tokens_owner_check", sql`num_nonnulls(user_id, recipient_device_id) = 1`)],
);

/**
 * 담당자 부재 기간 (7장 4-1, F-RCP-06, v0.12 `[제안]`, 부록 B 101번, #194).
 * 사용자당 진행 중이거나 예정인 부재는 1건이라 `user_id`가 기본 키입니다. 끝난 행은 조회 때 서버 시각과 비교해 없는 것으로 봅니다.
 */
export const userAbsences = pgTable(
  "user_absences",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id),
    startsAt: ts("starts_at").notNull(),
    endsAt: ts("ends_at").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [check("user_absences_period_check", sql`${t.endsAt} > ${t.startsAt}`)],
);

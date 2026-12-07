// 7장 4-1 계정, 4-2의 기관.
import { Role, UserStatus } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { boolean, check, integer, type AnyPgColumn, pgTable, text, uuid } from "drizzle-orm/pg-core";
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

export const refreshTokens = pgTable("refresh_tokens", {
  ...baseColumns(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  tokenHash: text("token_hash").notNull(),
  expiresAt: ts("expires_at").notNull(),
  revokedAt: ts("revoked_at"),
});

/**
 * FCM 토큰. `user_id`와 `recipient_device_id` 가운데 하나만 채웁니다.
 * `recipient_device_id`의 외래 키는 `recipient_devices`를 만드는 #169가 넣습니다.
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

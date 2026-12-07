// 7장 4-2 대상자·배정.
import { BenefitType, CareGroup, RecipientStatus } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { boolean, check, date, integer, pgTable, text, time, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agencies, users } from "./accounts.js";
import { baseColumns, ts, values } from "./columns.js";

export const recipients = pgTable("recipients", {
  ...baseColumns(),
  /** 대상자 번호. LLM 가명과 PDF 대조에 씀 */
  recipientCode: text("recipient_code").notNull().unique("recipients_recipient_code_key"),
  name: text("name").notNull(),
  birthDate: date("birth_date").notNull(),
  gender: text("gender").notNull(),
  /** 읍·면·동까지 */
  addressRegion: text("address_region").notNull(),
  /** 암호화 (`purpose=address`) */
  addressDetailEnc: text("address_detail_enc").notNull(),
  addressCheckRequiredAt: ts("address_check_required_at"),
  /** 암호화 (`purpose=phone`) */
  phoneEnc: text("phone_enc"),
  agencyId: uuid("agency_id")
    .notNull()
    .references(() => agencies.id),
  careGroup: text("care_group", { enum: values(CareGroup) }).notNull(),
  benefitType: text("benefit_type", { enum: values(BenefitType) }).notNull(),
  isSpecializedSupport: boolean("is_specialized_support").notNull(),
  serviceStartDate: date("service_start_date").notNull(),
  /** 비상연락망 목록. 암호화한 JSON (`purpose=contact`) */
  emergencyContactsEnc: text("emergency_contacts_enc").notNull(),
  livingNotes: text("living_notes"),
  /** 암호화 (`purpose=health`). 보호자용에서 제외 */
  healthNotesEnc: text("health_notes_enc"),
  /** 평소 취침 시간대(한국 시간). 명세의 기본 22:00~06:00은 설정 키가 없어 DB 기본값을 두지 않습니다. */
  sleepStart: time("sleep_start").notNull(),
  sleepEnd: time("sleep_end").notNull(),
  collectionConsentedAt: ts("collection_consented_at"),
  healthConsentedAt: ts("health_consented_at"),
  /** null이면 실시간 영상 열람 미동의 */
  liveVideoConsentedAt: ts("live_video_consented_at"),
  isGuardianAlertEnabled: boolean("is_guardian_alert_enabled").notNull(),
  status: text("status", { enum: values(RecipientStatus) }).notNull(),
  deletedAt: ts("deleted_at"),
});

/** 대상자 ↔ 담당자 배정. `alert_priority` 1은 1차, 2는 2차, null은 알림 순서 없음. */
export const recipientAssignments = pgTable(
  "recipient_assignments",
  {
    ...baseColumns(),
    recipientId: uuid("recipient_id")
      .notNull()
      .references(() => recipients.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    alertPriority: integer("alert_priority"),
  },
  (t) => [
    unique("recipient_assignments_recipient_id_user_id_key").on(t.recipientId, t.userId),
    uniqueIndex("recipient_assignments_alert_priority_key")
      .on(t.recipientId, t.alertPriority)
      .where(sql`alert_priority IS NOT NULL`),
    check("recipient_assignments_alert_priority_check", sql`alert_priority IN (1, 2)`),
  ],
);

export const guardians = pgTable("guardians", {
  ...baseColumns(),
  recipientId: uuid("recipient_id")
    .notNull()
    .references(() => recipients.id),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  relationship: text("relationship").notNull(),
  linkedAt: ts("linked_at").notNull(),
  /** null이면 연결 중 */
  unlinkedAt: ts("unlinked_at"),
});

export const guardianInvites = pgTable("guardian_invites", {
  ...baseColumns(),
  recipientId: uuid("recipient_id")
    .notNull()
    .references(() => recipients.id),
  codeHash: text("code_hash").notNull(),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  usedByUserId: uuid("used_by_user_id").references(() => users.id),
  createdBy: uuid("created_by")
    .notNull()
    .references(() => users.id),
  cancelledAt: ts("cancelled_at"),
});

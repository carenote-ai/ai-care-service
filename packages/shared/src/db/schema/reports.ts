// 7장 4-7 보고서.
import { DeliveryChannel, DeliveryStatus, ReportAudience, ReportStatus, ReportType } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { boolean, check, date, integer, jsonb, pgTable, text, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agencies, users } from "./accounts.js";
import { baseColumns, ts, values } from "./columns.js";
import { incidents } from "./incidents.js";
import { recipients } from "./recipients.js";
import { ReportAiStatus, ReportRevisionReason } from "./values.js";

/** 보고서. 행을 지우지 않습니다. */
export const reports = pgTable(
  "reports",
  {
    ...baseColumns(),
    type: text("type", { enum: values(ReportType) }).notNull(),
    recipientId: uuid("recipient_id")
      .notNull()
      .references(() => recipients.id),
    /** 일일 리포트의 대상 날짜 */
    reportDate: date("report_date"),
    incidentId: uuid("incident_id")
      .unique("reports_incident_id_key")
      .references(() => incidents.id),
    status: text("status", { enum: values(ReportStatus) }).notNull(),
    /** 판 번호. 재생성하면 1 증가 */
    revision: integer("revision").notNull().default(1),
    /** 동시 수정 방지용 번호 */
    version: integer("version").notNull().default(1),
    /** 생성 중(`GENERATING`)에는 비어 있습니다. */
    content: jsonb("content"),
    aiStatus: text("ai_status", { enum: values(ReportAiStatus) }),
    modelName: text("model_name"),
    promptVersion: text("prompt_version"),
    generationMs: integer("generation_ms"),
    hasAnomaly: boolean("has_anomaly").notNull().default(false),
    anomalyReasons: jsonb("anomaly_reasons").notNull().default([]),
    isTest: boolean("is_test").notNull(),
    /** 생성 뒤에 그 날짜의 안부확인이 바뀌었는지 */
    isInputChanged: boolean("is_input_changed").notNull().default(false),
    reviewedBy: uuid("reviewed_by").references(() => users.id),
    approvedAt: ts("approved_at"),
    /** 승인할 때의 기관 수신 주소(`agencies.report_email`). 이 주소로만 기관에 전달합니다(F-RPT-08, #896). 주소가 없었거나 이 칼럼 이전에 승인한 건은 비어 있습니다. */
    approvedAgencyEmail: text("approved_agency_email"),
    rejectedAt: ts("rejected_at"),
    rejectionReason: text("rejection_reason"),
    rejectionMissingItems: jsonb("rejection_missing_items"),
    /** 사건 보고서 보완의 담당자 입력 칸(`IncidentReportSupplement`, 04 F-RPT-06 끝, #178). 다시 만들 때 `content.accident`에 넣습니다. 일일 리포트는 비어 있습니다. */
    supplement: jsonb("supplement"),
    isAgencyPreviewChecked: boolean("is_agency_preview_checked").notNull().default(false),
    isGuardianPreviewChecked: boolean("is_guardian_preview_checked").notNull().default(false),
  },
  (t) => [unique("reports_type_recipient_id_report_date_key").on(t.type, t.recipientId, t.reportDate)],
);

/** 보고서 판과 수정 내역. */
export const reportRevisions = pgTable("report_revisions", {
  ...baseColumns(),
  reportId: uuid("report_id")
    .notNull()
    .references(() => reports.id),
  revision: integer("revision").notNull(),
  /** 그 판의 본문 */
  content: jsonb("content").notNull(),
  aiDraft: jsonb("ai_draft"),
  edits: jsonb("edits"),
  reason: text("reason", { enum: values(ReportRevisionReason) }).notNull(),
  /** AI이면 null */
  createdBy: uuid("created_by").references(() => users.id),
});

/** 전달 기록. 수신자는 `guardian_user_id`와 `agency_id` 가운데 하나입니다. */
export const reportDeliveries = pgTable(
  "report_deliveries",
  {
    ...baseColumns(),
    reportId: uuid("report_id")
      .notNull()
      .references(() => reports.id),
    audience: text("audience", { enum: values(ReportAudience) }).notNull(),
    channel: text("channel", { enum: values(DeliveryChannel) }).notNull(),
    guardianUserId: uuid("guardian_user_id").references(() => users.id),
    agencyId: uuid("agency_id").references(() => agencies.id),
    status: text("status", { enum: values(DeliveryStatus) }).notNull(),
    /** 기관에 보낸 PDF의 S3 경로 (개인정보 없음) */
    attachmentStorageKey: text("attachment_storage_key"),
    /** 기관 메일 줄이 보내는 주소(승인 당시 값). 보호자 줄은 비어 있습니다(F-RPT-08, #896) */
    recipientAddress: text("recipient_address"),
    attemptCount: integer("attempt_count").notNull().default(0),
    /** 수동 재전송 횟수. 받는 사람마다 `report.resend_max_count`까지 (보안 SR-09) */
    resendCount: integer("resend_count").notNull().default(0),
    lastError: text("last_error"),
    deliveredAt: ts("delivered_at"),
    readAt: ts("read_at"),
  },
  (t) => [
    check("report_deliveries_target_check", sql`num_nonnulls(guardian_user_id, agency_id) = 1`),
    // 보고서마다 받는 사람·채널 하나에 한 줄. 같은 작업이 동시에 처리돼도 두 줄이 되지 않게 합니다.
    uniqueIndex("report_deliveries_recipient_key").on(t.reportId, t.channel, sql`coalesce(${t.guardianUserId}, ${t.agencyId})`),
  ],
);

// 7장 4-6 안부확인·문서.
import { DocumentStatus, VisitLogSource, VisitLogStatus } from "@ai-care/contracts";
import { boolean, date, index, integer, jsonb, type AnyPgColumn, pgTable, real, text, time, uuid } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";
import { baseColumns, ts, values } from "./columns.js";
import { recipients } from "./recipients.js";

/** 업로드한 PDF와 추출 상태. `storage_key`에 개인정보를 넣지 않습니다. */
export const documents = pgTable("documents", {
  ...baseColumns(),
  recipientId: uuid("recipient_id")
    .notNull()
    .references(() => recipients.id),
  uploadedBy: uuid("uploaded_by")
    .notNull()
    .references(() => users.id),
  storageKey: text("storage_key").notNull(),
  /** 아래 값은 추출이 끝난 뒤 채웁니다. */
  textStorageKey: text("text_storage_key"),
  fileSize: integer("file_size").notNull(),
  pageCount: integer("page_count"),
  status: text("status", { enum: values(DocumentStatus) }).notNull(),
  failReason: text("fail_reason"),
  modelName: text("model_name"),
  /** 보존 기간이 지나 S3에서 원본과 추출 텍스트를 지운 시각(#153). 값이 있으면 파일은 없고 경로만 남아 있습니다. */
  originalDeletedAt: ts("original_deleted_at"),
});

/**
 * 안부확인 기록. 항목 값은 작성 중(`DRAFT`)이나 PDF 추출 직후에 비어 있을 수 있어 null을 허용합니다.
 * 필수 항목 검사는 `packages/contracts`의 안부확인 정의로 확정할 때 합니다.
 */
export const visitLogs = pgTable(
  "visit_logs",
  {
    ...baseColumns(),
    recipientId: uuid("recipient_id")
      .notNull()
      .references(() => recipients.id),
    careWorkerId: uuid("care_worker_id")
      .notNull()
      .references(() => users.id),
    /** 입력 항목 정의 버전 */
    schemaVersion: text("schema_version").notNull(),
    status: text("status", { enum: values(VisitLogStatus) }).notNull(),
    source: text("source", { enum: values(VisitLogSource) }).notNull(),
    documentId: uuid("document_id").references(() => documents.id),
    visitDate: date("visit_date").notNull(),
    startTime: time("start_time"),
    endTime: time("end_time"),
    serviceType: text("service_type"),
    health: text("health"),
    mealStatus: text("meal_status"),
    mealCount: integer("meal_count"),
    medication: text("medication"),
    emotion: text("emotion"),
    specialNote: text("special_note"),
    memo: text("memo"),
    temperatureC: real("temperature_c"),
    systolicBp: integer("systolic_bp"),
    diastolicBp: integer("diastolic_bp"),
    fallRiskEnv: text("fall_risk_env"),
    fireHeating: text("fire_heating"),
    cameraStatus: text("camera_status"),
    callResult: text("call_result"),
    missedCallCount: integer("missed_call_count"),
    voiceAbnormality: text("voice_abnormality"),
    /** "주소가 맞습니까"의 답. 아니오이면 `recipients.address_check_required_at`을 채움 */
    addressConfirmed: boolean("address_confirmed"),
    /** AI가 추출한 원래 값 (사람이 고치기 전) */
    extractedValues: jsonb("extracted_values"),
    /** 누락·확인 필요 목록 */
    review: jsonb("review"),
    confirmedAt: ts("confirmed_at"),
    supersededById: uuid("superseded_by_id").references((): AnyPgColumn => visitLogs.id),
  },
  (t) => [index("visit_logs_recipient_id_visit_date_idx").on(t.recipientId, t.visitDate)],
);

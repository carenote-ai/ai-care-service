// 7장 4-9 챗봇 검색 조각 (이슈 #165). HNSW 색인은 마이그레이션이 만듭니다.
import { ReportIndexAudience, ReportType } from "@ai-care/contracts";
import { date, integer, pgTable, text, uuid, vector } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";
import { baseColumns, values } from "./columns.js";
import { recipients } from "./recipients.js";
import { reports } from "./reports.js";

export const reportChunks = pgTable("report_chunks", {
  ...baseColumns(),
  reportId: uuid("report_id")
    .notNull()
    .references(() => reports.id),
  revision: integer("revision").notNull(),
  recipientId: uuid("recipient_id")
    .notNull()
    .references(() => recipients.id),
  reportType: text("report_type", { enum: values(ReportType) }).notNull(),
  reportDate: date("report_date").notNull(),
  audience: text("audience", { enum: values(ReportIndexAudience) }).notNull(),
  /** 이 전달본을 받은 보호자 (보호자용만) */
  guardianUserId: uuid("guardian_user_id").references(() => users.id),
  /** 보고서 구성 항목 번호와 그 안의 순서 */
  section: integer("section").notNull(),
  seq: integer("seq").notNull(),
  /** 가명 처리한 본문 */
  contentPseudo: text("content_pseudo").notNull(),
  embedding: vector("embedding", { dimensions: 1024 }).notNull(),
  embeddingModel: text("embedding_model").notNull(),
  embeddingDim: integer("embedding_dim").notNull(),
});

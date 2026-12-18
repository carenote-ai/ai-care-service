import { LlmTask } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { check, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";
import { ts, values } from "./columns.js";

/**
 * 관리자가 작업(`LlmTask`)마다 고른 LLM 모델 별칭 (명세 07장 4-8, 02 F-ADM-04, 부록 B 286·317번, 이슈 #417). v0.19 `[제안]`
 * 작업마다 한 줄이고 줄이 없으면 처음 값(`LLM_MODEL`, 챗봇은 `LLM_CHAT_MODEL`)을 씁니다. 별칭만 두고 모델의 주소·키는 두지 않습니다.
 * 명세가 `task`를 기본 키로 정해 다른 표의 `id` 칸을 두지 않습니다(공통 규약 9 "기본 컬럼"과 다름, PR 본문).
 * 바꾼 이력은 감사 로그 `ADMIN_LLM_MODEL_CHANGED`에 있습니다.
 */
export const llmModelSettings = pgTable(
  "llm_model_settings",
  {
    task: text("task", { enum: values(LlmTask) }).primaryKey(),
    /** 별칭. 영문·숫자·`:` `_` `.` `-`, 47자까지(부록 B 317번) */
    modelAlias: text("model_alias").notNull(),
    /** 마지막으로 바꾼 관리자 */
    updatedBy: uuid("updated_by")
      .notNull()
      .references(() => users.id),
    createdAt: ts("created_at").notNull().defaultNow(),
    updatedAt: ts("updated_at").notNull().defaultNow(),
  },
  () => [
    check("llm_model_settings_task_check", sql`task IN ('DOCUMENT_EXTRACT', 'DAILY_REPORT', 'CHAT')`),
    check("llm_model_settings_model_alias_check", sql`model_alias ~ '^[A-Za-z0-9:_.-]{1,47}$'`),
  ],
);

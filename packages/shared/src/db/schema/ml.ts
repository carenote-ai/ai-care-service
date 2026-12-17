// 7장 4-9 판단 보조(F-AI-01). 학습용 뷰 `ml_training_incidents`는 SQL 마이그레이션(202612171500)에만 있고 Drizzle로 읽지 않습니다.
import { sql } from "drizzle-orm";
import { boolean, check, integer, pgTable, unique } from "drizzle-orm/pg-core";
import { baseColumns } from "./columns.js";

/**
 * 학습용 뷰가 쓰는 설정값 한 줄(명세 [제안], #201). 원본은 `config/detection.yaml`이고 API가 켜질 때 덮어씁니다(`syncMlViewSettings`).
 * SQL 뷰는 설정 파일을 읽지 못해서 둡니다. ML Job·Grafana 계정에는 권한을 주지 않습니다.
 */
export const mlViewSettings = pgTable(
  "ml_view_settings",
  {
    ...baseColumns(),
    /** 한 줄 표시. 늘 참 */
    singleton: boolean("singleton").notNull().default(true),
    /** `incident.reopen_window_min`. 끝난 지 이 시간이 지난 사건만 뷰에 들어갑니다(F-AI-01 4번). */
    reopenWindowMin: integer("reopen_window_min").notNull(),
  },
  (t) => [
    unique("ml_view_settings_singleton_key").on(t.singleton),
    check("ml_view_settings_singleton_check", sql`singleton`),
    check("ml_view_settings_reopen_window_min_check", sql`reopen_window_min > 0`),
  ],
);

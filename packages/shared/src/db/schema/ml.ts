// 7장 4-9 판단 보조(F-AI-01). 학습용 뷰 `ml_training_incidents`는 SQL 마이그레이션(202612171500)에만 있고 Drizzle로 읽지 않습니다.
import { sql } from "drizzle-orm";
import { boolean, check, integer, pgTable, real, text, unique, uuid } from "drizzle-orm/pg-core";
import { baseColumns, ts } from "./columns.js";
import { incidents } from "./incidents.js";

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

/**
 * 섀도 판정 결과(F-AI-03, #203). 쓰는 쪽은 인프라 `ml-shadow` Job이고 앱은 읽지도 쓰지도 않습니다.
 * 앱의 어떤 응답·푸시·보고서 입력에도 이 표의 값을 넣지 않습니다(허용 목록에 칸을 넣지 않음).
 * 판정용 뷰 `ml_shadow_incidents`는 마이그레이션 SQL에만 있고 Drizzle로 읽지 않습니다.
 */
export const shadowPredictions = pgTable(
  "shadow_predictions",
  {
    ...baseColumns(),
    incidentId: uuid("incident_id")
      .notNull()
      .references(() => incidents.id, { onDelete: "cascade" }),
    modelName: text("model_name").notNull(),
    modelVersion: text("model_version").notNull(),
    /** 모델이 낸 낙상 확률(0~1). 내부 값이며 화면에 보이지 않음 */
    fallProb: real("fall_prob").notNull(),
    /** `shadow.record_threshold` 이상인지 */
    predictedFall: boolean("predicted_fall").notNull(),
    predictedAt: ts("predicted_at").notNull(),
  },
  (t) => [
    unique("shadow_predictions_incident_model_key").on(t.incidentId, t.modelName, t.modelVersion),
    check("shadow_predictions_fall_prob_check", sql`fall_prob >= 0 AND fall_prob <= 1`),
  ],
);

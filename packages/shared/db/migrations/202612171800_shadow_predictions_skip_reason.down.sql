-- 202612171800_shadow_predictions_skip_reason 되돌리기. 건너뛴 행(fall_prob가 없는 행)을 지우고 칸을 원래대로 되돌립니다.
DELETE FROM shadow_predictions WHERE skip_reason IS NOT NULL;
ALTER TABLE shadow_predictions
  DROP CONSTRAINT shadow_predictions_result_or_skip_check,
  DROP CONSTRAINT shadow_predictions_skip_reason_check,
  DROP COLUMN skip_reason,
  ALTER COLUMN fall_prob SET NOT NULL,
  ALTER COLUMN predicted_fall SET NOT NULL;

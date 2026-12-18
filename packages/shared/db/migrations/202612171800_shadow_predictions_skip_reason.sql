-- 202612171800_shadow_predictions_skip_reason: 판정하지 못해 건너뛴 사건도 shadow_predictions에 사유와 함께 남김 (명세 08 F-AI-03, 07장 4-9, 이슈 #875)
--
-- 인프라 ml-shadow Job이 판정할 수 없는 사건(z 없는 형식 버전 1, 15fps가 아닌 클립, 사람 없음, 3초보다 짧음 등)을 매시간 다시 골라 클립을 다시 읽지 않게,
-- "이 모델 버전으로 이 사건을 처리했는지"를 이 표 한 곳에서 관리합니다. 별도 skip 표는 만들지 않습니다.
--   skip_reason: NULL이면 판정한 행(지금과 같음), 값이 있으면 건너뛴 행. 값은 NO_CLIP, NO_Z, LOW_FPS, NO_FRAMES, BAD_SHAPE, TOO_SHORT, NO_PERSON.
--   fall_prob, predicted_fall: NULL 허용. 건너뛴 행에서만 NULL이고, 판정한 행에서는 지금처럼 반드시 있습니다(CHECK).
--   유일 제약 (incident_id, model_name, model_version)과 권한(ml_job, grafana_ro)은 바꾸지 않습니다.
--   기존 행은 skip_reason이 NULL이고 fall_prob, predicted_fall이 이미 들어 있어 그대로 유효합니다(데이터 변환 없음).
-- 되돌리기: 202612171800_shadow_predictions_skip_reason.down.sql

ALTER TABLE shadow_predictions
  ADD COLUMN skip_reason text,
  ALTER COLUMN fall_prob DROP NOT NULL,
  ALTER COLUMN predicted_fall DROP NOT NULL,
  ADD CONSTRAINT shadow_predictions_skip_reason_check CHECK (
    skip_reason IS NULL OR skip_reason IN ('NO_CLIP', 'NO_Z', 'LOW_FPS', 'NO_FRAMES', 'BAD_SHAPE', 'TOO_SHORT', 'NO_PERSON')
  ),
  ADD CONSTRAINT shadow_predictions_result_or_skip_check CHECK (
    (skip_reason IS NULL AND fall_prob IS NOT NULL AND predicted_fall IS NOT NULL)
    OR (skip_reason IS NOT NULL AND fall_prob IS NULL AND predicted_fall IS NULL)
  );

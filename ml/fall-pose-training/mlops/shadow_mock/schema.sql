-- 섀도 판정 Job 연출 데이터용 대역 표 (로컬·노트북 전용. 운영 DB에 넣지 않습니다)
--
-- 진짜 뷰 ml_shadow_incidents와 표 shadow_predictions는 앱 마이그레이션(#203)이 public 스키마에 만듭니다.
-- 그 전까지 Job을 시험하려고 같은 칸을 shadow_mock 스키마에 만듭니다. Job은 --schema shadow_mock으로 읽고 씁니다.
-- 칸은 명세 07장 4-9와 마이그레이션 202612171600·202612171800(skip_reason, #875)과 같습니다. 뷰가 생기면 이 파일과 shadow_mock 스키마를 지웁니다.

CREATE SCHEMA IF NOT EXISTS shadow_mock;

DROP TABLE IF EXISTS shadow_mock.shadow_predictions;
DROP TABLE IF EXISTS shadow_mock.ml_training_incidents;
DROP TABLE IF EXISTS shadow_mock.ml_shadow_incidents;

-- 진짜는 읽기 전용 뷰. 칸: incident_id, start_type(FALL·LYING_TO_FALL), is_test, detected_at, clips(JSON 배열)
CREATE TABLE shadow_mock.ml_shadow_incidents (
  incident_id uuid PRIMARY KEY,
  start_type text NOT NULL CHECK (start_type IN ('FALL', 'LYING_TO_FALL')),
  is_test boolean NOT NULL,
  detected_at timestamptz NOT NULL,
  clips jsonb NOT NULL
);

CREATE TABLE shadow_mock.shadow_predictions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  incident_id uuid NOT NULL REFERENCES shadow_mock.ml_shadow_incidents (incident_id) ON DELETE CASCADE,
  model_name text NOT NULL,
  model_version text NOT NULL,
  fall_prob real CHECK (fall_prob >= 0 AND fall_prob <= 1),
  predicted_fall boolean,
  skip_reason text CHECK (
    skip_reason IS NULL OR skip_reason IN ('NO_CLIP', 'NO_Z', 'LOW_FPS', 'NO_FRAMES', 'BAD_SHAPE', 'TOO_SHORT', 'NO_PERSON')
  ),
  predicted_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (incident_id, model_name, model_version),
  -- 판정한 행은 점수가 있고, 건너뛴 행은 사유만 있음(마이그레이션 202612171800, #875)
  CHECK (
    (skip_reason IS NULL AND fall_prob IS NOT NULL AND predicted_fall IS NOT NULL)
    OR (skip_reason IS NOT NULL AND fall_prob IS NULL AND predicted_fall IS NULL)
  )
);

-- 진짜는 읽기 전용 뷰(마이그레이션 202612171500). 평가 Job(shadow_eval)과 재학습 Job(train)이 쓰는 칸만 둠
-- label 은 담당자가 넣은 결과 분류. 뷰에는 REAL_FALL·FALSE_ALARM 만 나옴
-- recipient_key 는 대상자 가명 ID(HMAC), score 는 규칙 기반 의심 점수, clips 는 ml_shadow_incidents 와 같은 모양
CREATE TABLE shadow_mock.ml_training_incidents (
  incident_id uuid PRIMARY KEY REFERENCES shadow_mock.ml_shadow_incidents (incident_id) ON DELETE CASCADE,
  recipient_key text NOT NULL,
  start_type text NOT NULL CHECK (start_type IN ('FALL', 'LYING_TO_FALL')),
  is_test boolean NOT NULL,
  score real,
  clips jsonb NOT NULL,
  label text NOT NULL CHECK (label IN ('REAL_FALL', 'FALSE_ALARM')),
  false_alarm_reason text CHECK (false_alarm_reason IN ('SIT_OR_LIE', 'PICK_UP', 'CAMERA_BLOCKED', 'OTHER')),
  close_method text CHECK (close_method IN ('SCREEN_ONLY', 'PHONE', 'VISIT', 'CALL_119'))
);

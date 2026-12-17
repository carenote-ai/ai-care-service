-- 202612171600_shadow_predictions: 섀도 판정 기록 표와 판정용 읽기 전용 뷰 (명세 08 F-AI-03, 07장 4-9, 부록 B 132·249·253·296·346번, 이슈 #203)
--
-- 표 shadow_predictions: 인프라 ml-shadow Job이 낙상 확률을 사건·모델 버전마다 한 건씩 씁니다. 앱은 읽지도 쓰지도 않습니다.
--   incident_id 외래 키는 ON DELETE CASCADE(부록 B 132번). 사건은 지우지 않으므로 실제로 함께 지워지는 일은 없고 좌표 보존 기간과 관계없습니다.
--   (incident_id, model_name, model_version) 유일: 같은 사건을 같은 모델 버전으로 두 번 기록하지 않습니다.
--   좌표와 라벨은 담지 않습니다.
--
-- 뷰 ml_shadow_incidents: 판정 Job이 아직 판정하지 않은 사건을 고르는 읽기 전용 뷰.
--   클립이 있는 낙상 사건(FALL, 누움 확인에서 낙상 절차로 넘어간 LYING_LONG·CHAIN은 start_type LYING_TO_FALL)을
--   끝났는지, 결과 분류가 있는지와 관계없이 보여 줍니다. 학습용 뷰는 끝난 지 10분이 지나 라벨이 든 사건만 보여 새 사건을 다음 정시에 판정할 수 없습니다.
--   관리자 모의 낙상(mock_fall_scenario 있음)은 뺍니다(부록 B 296번). 클립이 지워진 사건은 나오지 않습니다(좌표 보존 기간).
--   라벨(결과 분류·오탐 사유·조치), 대상자 ID, outcome_by, 이름, 주소, 전화번호, 메모는 넣지 않습니다.
--   clips는 ml_training_incidents와 같은 형식입니다.
--   뷰는 만든 계정(app)의 권한으로 표를 읽습니다(security_invoker 끔). 켜면 원본 표 권한이 없는 ml_job이 읽지 못합니다.
--
-- 권한(부록 B 253번): ml_job은 뷰 SELECT와 shadow_predictions SELECT·INSERT·UPDATE, grafana_ro는 shadow_predictions SELECT.
--   역할은 인프라 db-init(로컬은 infra/local/init-db.sql)이 만듭니다. 여기서는 GRANT만 하고 CREATE ROLE은 넣지 않습니다.
-- 되돌리기: 202612171600_shadow_predictions.down.sql

CREATE TABLE shadow_predictions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  incident_id uuid NOT NULL REFERENCES incidents (id) ON DELETE CASCADE,
  model_name text NOT NULL,
  model_version text NOT NULL,
  fall_prob real NOT NULL,
  predicted_fall boolean NOT NULL,
  predicted_at timestamp with time zone NOT NULL,
  CONSTRAINT shadow_predictions_incident_model_key UNIQUE (incident_id, model_name, model_version),
  CONSTRAINT shadow_predictions_fall_prob_check CHECK (fall_prob >= 0 AND fall_prob <= 1)
);
CREATE TRIGGER shadow_predictions_set_updated_at BEFORE UPDATE ON shadow_predictions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE VIEW ml_shadow_incidents AS
SELECT
  i.id AS incident_id,
  CASE WHEN i.type = 'FALL' THEN 'FALL' ELSE 'LYING_TO_FALL' END AS start_type,
  i.is_test,
  i.detected_at,
  c.clips
FROM incidents i
JOIN LATERAL (
  SELECT jsonb_agg(
           jsonb_build_object(
             'device_id', ic.device_id,
             'detected', ic.device_id IS NOT DISTINCT FROM i.source_device_id,
             'fps', ic.fps,
             'frames', ic.frames,
             'schema_version', ic.schema_version,
             'landmark_model', ic.landmark_model
           )
           ORDER BY (ic.device_id IS NOT DISTINCT FROM i.source_device_id) DESC, ic.device_id, ic.start_at
         ) AS clips
  FROM incident_clips ic
  WHERE ic.incident_id = i.id
) c ON c.clips IS NOT NULL
WHERE (i.type = 'FALL' OR (i.type = 'LYING_LONG' AND i.escalation_mode = 'CHAIN'))
  AND i.mock_fall_scenario IS NULL;

GRANT SELECT ON ml_shadow_incidents TO ml_job;
GRANT SELECT, INSERT, UPDATE ON shadow_predictions TO ml_job;
GRANT SELECT ON shadow_predictions TO grafana_ro;

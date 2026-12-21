-- 202612211200_ml_shadow_eval: Grafana 섀도 판정 대시보드용 읽기 전용 뷰 (명세 08 F-AI-03, 07장 4-9, 부록 B 369번, 이슈 #1051, #203 완료 조건 8번)
--
-- 뷰 ml_shadow_eval: 사건별 섀도 판정(shadow_predictions)과 담당자 결과 분류(incidents.outcome 등)를 한 줄에 나란히 보여 줍니다.
--   grafana_ro는 incidents 원본을 읽지 못하므로, 판정과 라벨 칸만 묶어 이 뷰 하나만 엽니다.
--   행: ml_shadow_incidents와 같은 사건 범위(클립이 있는 낙상 사건, FALL과 누움 확인에서 낙상 절차로 넘어간 LYING_LONG·CHAIN).
--       좌표 보존 기간이 지나 클립이 지워져도 판정 행이 있으면 남깁니다(과거 평가 기록이 대시보드에서 빠지지 않게).
--       클립도 판정도 없는 사건은 판정 Job이 고르지 않아 늘 판정 대기로 남으므로 뺍니다.
--       다만 관리자 모의 낙상은 빼지 않고 is_mock = true로 보여 줍니다(대시보드에서 실제·연출을 가르기 위해). 판정 Job은 모의 낙상을 판정하지 않으므로 판정 칸은 비어 있습니다.
--   shadow_predictions는 LEFT JOIN입니다. 판정이 아직 없는 사건은 판정 칸이 null인 한 줄, 라벨이 아직 없는 사건은 라벨 칸이 null인 한 줄로 나옵니다.
--   같은 사건을 모델 버전마다 판정하면 모델 버전마다 한 줄입니다(incident_id가 겹칠 수 있음. 유일한 키는 incident_id, model_name, model_version).
--   건너뛴 판정(skip_reason 있음)은 fall_prob·predicted_fall이 null입니다. 집계하는 쪽은 skip_reason IS NULL 조건을 넣습니다.
--   넣지 않은 칸: 대상자 ID·이름·주소·전화번호, outcome_by·closed_by 등 사람 ID, 메모·조치 자유 문장, features·클립 좌표.
--   뷰는 만든 계정(app)의 권한으로 표를 읽습니다(security_invoker 끔). 켜면 원본 표 권한이 없는 grafana_ro가 읽지 못합니다.
--
-- 권한: grafana_ro는 이 뷰 SELECT만 새로 받습니다. incidents 등 원본 표 권한은 주지 않습니다.
--   역할은 인프라 db-init(로컬은 infra/local/init-db.sql)이 만듭니다. 여기서는 GRANT만 하고 CREATE ROLE은 넣지 않습니다.
-- 되돌리기: 202612211200_ml_shadow_eval.down.sql

CREATE VIEW ml_shadow_eval AS
SELECT
  i.id AS incident_id,
  i.display_no,
  i.detected_at,
  CASE WHEN i.type = 'FALL' THEN 'FALL' ELSE 'LYING_TO_FALL' END AS start_type,
  i.is_test,
  i.mock_fall_scenario IS NOT NULL AS is_mock,
  i.score,
  i.outcome,
  i.false_alarm_reason,
  i.close_method,
  i.closed_at,
  sp.model_name,
  sp.model_version,
  sp.fall_prob,
  sp.predicted_fall,
  sp.predicted_at,
  sp.skip_reason
FROM incidents i
LEFT JOIN shadow_predictions sp ON sp.incident_id = i.id
WHERE (i.type = 'FALL' OR (i.type = 'LYING_LONG' AND i.escalation_mode = 'CHAIN'))
  AND (sp.id IS NOT NULL OR EXISTS (SELECT 1 FROM incident_clips ic WHERE ic.incident_id = i.id));

GRANT SELECT ON ml_shadow_eval TO grafana_ro;

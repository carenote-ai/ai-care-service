-- 202612171500_ml_training_incidents: 판단 보조 학습용 읽기 전용 뷰 (명세 08 F-AI-01, 07장 4-9, 부록 B 117·119·127·129·249·253·296번, 이슈 #201)
--
-- 뷰 ml_training_incidents: 담당자가 넣은 결과 분류(REAL_FALL·FALSE_ALARM)만 정답으로 삼는 학습 자료. 학습 Job(ml_job)은 원본 표 대신 이 뷰만 읽습니다.
--   빼는 사건(F-AI-01 4번): 낙상이 아닌 사건(누움 확인에서 낙상 절차로 넘어간 LYING_LONG·CHAIN은 start_type LYING_TO_FALL로 넣음),
--   관리자 모의 낙상(mock_fall_scenario 있음), 종료 수단 SELF_CONFIRM·NEW_INCIDENT, 끝나지 않았거나 끝난 지 incident.reopen_window_min이 지나지 않은 사건,
--   결과 분류가 없거나 OTHER인 사건, 클립이 없는 사건.
--   다시 열기(#179)는 새 사건을 만들고 원래 사건의 결과 분류를 OTHER로 바꾸므로, 원래 사건은 빠지고 새 사건이 자기 최종 조치로 들어옵니다.
--   action_label: 119 신고(담당자 조치 CALL_119 또는 자동 119 전환 escalated_at) > 현장 대응 > 오탐. 조치가 없으면 null.
--   outcome_by·이름·주소·전화번호·메모는 넣지 않습니다. 좌표는 incident_clips를 그대로 읽어 30일 보존을 따릅니다(복사하지 않음).
--
-- 대상자 가명 ID(할 일 4-1, #308 보안 답, 12/15 사용자 결정, 보안 확인 전): 원래 recipient_id 대신 칸 recipient_key에
--   HMAC-SHA256(키, recipient_id 문자열)의 16진 문자열을 냅니다. 키는 인프라 db-init Job이 넣는 ml_private.pseudonym_key(#642)에서 읽습니다.
--   뷰는 만든 계정(app)의 권한으로 표를 읽으므로(security_invoker 끔, 부록 B 253번) 키를 쓸 수 있고, ml_job·grafana_ro는 키 표를 읽지 못합니다.
--   키 줄이 없으면 뷰는 빈 결과입니다(가명 ID 없이 내보내지 않음).
--   운영에서 키 표가 없으면 이 마이그레이션은 실패합니다(db-init이 먼저 돌아야 함). 로컬·CI(슈퍼유저)에서만 같은 모양의 빈 표를 대신 만듭니다.
--   키 값은 이 파일에 쓰지 않습니다.
--
-- 표 ml_view_settings: 뷰가 쓰는 설정값 한 줄. 값의 원본은 config/detection.yaml이고 API가 켜질 때 덮어씁니다(syncMlViewSettings).
--   SQL 뷰는 설정 파일을 읽을 수 없어서 둡니다. 줄이 없으면(API가 한 번도 켜지지 않음) 뷰는 빈 결과입니다. 표 이름과 칸은 명세 [제안]입니다.
--
-- 권한(07장 4-9, 부록 B 253번): ml_job은 뷰 전체 SELECT. grafana_ro는 recipient_key를 뺀 칸만 SELECT(칸 단위 GRANT, 할 일 4-1).
--   역할은 인프라 db-init(로컬은 infra/local/init-db.sql)이 만듭니다. 여기서는 GRANT만 합니다.
-- 되돌리기: 202612171500_ml_training_incidents.down.sql

CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$
BEGIN
  IF to_regclass('ml_private.pseudonym_key') IS NULL THEN
    IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
      RAISE EXCEPTION 'ml_private.pseudonym_key가 없습니다. 인프라 db-init Job이 먼저 돌아야 합니다(#642).';
    END IF;
    -- 로컬·CI 전용 대역: 운영(db-init)과 같은 모양, PUBLIC 권한 없음. 키 줄은 넣지 않습니다(시험이 고정 개발 키를 넣음).
    CREATE SCHEMA IF NOT EXISTS ml_private;
    REVOKE ALL ON SCHEMA ml_private FROM PUBLIC;
    CREATE TABLE ml_private.pseudonym_key (
      id smallint PRIMARY KEY CHECK (id = 1),
      key bytea NOT NULL CHECK (octet_length(key) = 32),
      updated_at timestamp with time zone NOT NULL DEFAULT now()
    );
    REVOKE ALL ON ml_private.pseudonym_key FROM PUBLIC;
  END IF;
END $$;

CREATE TABLE ml_view_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  singleton boolean NOT NULL DEFAULT true,
  reopen_window_min integer NOT NULL,
  CONSTRAINT ml_view_settings_singleton_key UNIQUE (singleton),
  CONSTRAINT ml_view_settings_singleton_check CHECK (singleton),
  CONSTRAINT ml_view_settings_reopen_window_min_check CHECK (reopen_window_min > 0)
);
CREATE TRIGGER ml_view_settings_set_updated_at BEFORE UPDATE ON ml_view_settings FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE VIEW ml_training_incidents AS
SELECT
  i.id AS incident_id,
  encode(hmac(convert_to(i.recipient_id::text, 'UTF8'), k.key, 'sha256'), 'hex') AS recipient_key,
  CASE WHEN i.type = 'FALL' THEN 'FALL' ELSE 'LYING_TO_FALL' END AS start_type,
  i.is_test,
  i.detected_at,
  i.config_version,
  i.score,
  i.features,
  c.clips,
  i.outcome AS label,
  i.false_alarm_reason,
  CASE
    WHEN i.escalated_at IS NOT NULL OR a.has_call_119 THEN 'CALL_119'
    WHEN a.has_on_site THEN 'ON_SITE'
    WHEN a.has_false_alarm THEN 'FALSE_ALARM'
  END AS action_label,
  i.close_method,
  i.closed_at
FROM incidents i
JOIN ml_private.pseudonym_key k ON k.id = 1
CROSS JOIN ml_view_settings s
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
LEFT JOIN LATERAL (
  SELECT
    bool_or(ia.action_type = 'CALL_119') AS has_call_119,
    bool_or(ia.action_type = 'ON_SITE') AS has_on_site,
    bool_or(ia.action_type = 'FALSE_ALARM') AS has_false_alarm
  FROM incident_actions ia
  WHERE ia.incident_id = i.id
) a ON true
WHERE (i.type = 'FALL' OR (i.type = 'LYING_LONG' AND i.escalation_mode = 'CHAIN'))
  AND i.mock_fall_scenario IS NULL
  AND i.close_method IS DISTINCT FROM 'SELF_CONFIRM'
  AND i.close_method IS DISTINCT FROM 'NEW_INCIDENT'
  AND i.closed_at IS NOT NULL
  AND i.closed_at + make_interval(mins => s.reopen_window_min) <= now()
  AND i.outcome IN ('REAL_FALL', 'FALSE_ALARM');

GRANT SELECT ON ml_training_incidents TO ml_job;
GRANT SELECT (
  incident_id, start_type, is_test, detected_at, config_version, score, features, clips,
  label, false_alarm_reason, action_label, close_method, closed_at
) ON ml_training_incidents TO grafana_ro;

-- 202612141610_detection_config_versions: 감지 설정 버전 보관 (명세 02 F-DEV-06 2번, 03 F-DET-03 5번, 이슈 #95)
--
-- 서버는 지금 버전과 직전 버전의 감지 값을 보관하고, 감지 이벤트에 실린 설정 버전의 값으로 낙상 점수를 다시 계산합니다.
-- 표 이름과 칸은 07장에 없어 `[제안]`입니다(PR 본문).
-- config_version: 감지 값으로 만든 버전(유일). values: 그 버전의 감지 값(설정 파일 키 이름 그대로).
-- activated_at: 그 버전으로 API가 마지막으로 켜진 DB 시각. 직전 버전은 지금 버전이 아닌 행 중 이 값이 가장 늦은 행입니다.
-- 새 표라 기존 행이 없습니다. API가 켜질 때 지금 버전 행을 넣습니다.
-- 되돌리기: 202612141610_detection_config_versions.down.sql

CREATE TABLE detection_config_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  config_version text NOT NULL,
  profile text NOT NULL,
  values jsonb NOT NULL,
  activated_at timestamp with time zone NOT NULL,
  CONSTRAINT detection_config_versions_config_version_key UNIQUE (config_version),
  CONSTRAINT detection_config_versions_profile_check CHECK (profile IN ('operation', 'demo'))
);
CREATE TRIGGER detection_config_versions_set_updated_at BEFORE UPDATE ON detection_config_versions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

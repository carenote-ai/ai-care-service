-- 빈 데이터 디렉터리로 처음 뜰 때 한 번만 실행됩니다(postgres 이미지의 docker-entrypoint-initdb.d).
-- 운영에서는 인프라 db-init Job이 같은 일을 합니다(풀스택 12/6 요청 결정 1·3).
CREATE EXTENSION IF NOT EXISTS vector;
-- ML Job·Grafana 읽기 계정. 앱 마이그레이션의 GRANT ... TO ml_job, grafana_ro가 로컬에서도 실패하지 않게 이름만 만듭니다(로그인 없음).
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'ml_job') THEN
    CREATE ROLE ml_job NOLOGIN;
  END IF;
  -- Grafana 대시보드 읽기 계정(#216 ③). 운영은 db-init이 LOGIN으로 만듭니다.
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    CREATE ROLE grafana_ro NOLOGIN;
  END IF;
END $$;

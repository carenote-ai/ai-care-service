-- 시험용 DB 와 계정. 운영 DB(aicare)와 운영 계정은 건드리지 않음. psql 변수 pw 로 비밀번호를 받음
-- 연결 상한 20: 워커 2개 x 5 + 부하 도구 4 = 14. 이 상한 때문에 시험이 운영 연결을 더 잠식할 수 없음
CREATE ROLE loadtest LOGIN CONNECTION LIMIT 20 PASSWORD :'pw';
CREATE DATABASE loadtest;
REVOKE CONNECT ON DATABASE loadtest FROM PUBLIC;
GRANT CONNECT, TEMPORARY, CREATE ON DATABASE loadtest TO loadtest;
\c loadtest
CREATE EXTENSION IF NOT EXISTS vector;
GRANT USAGE, CREATE ON SCHEMA public TO loadtest;
-- 마이그레이션이 이 표가 있어야 진행됨. 정의는 배포 저장소 db-init 과 같고, 키는 넣지 않음(시험에서 안 씀)
CREATE SCHEMA ml_private;
CREATE TABLE ml_private.pseudonym_key (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  key bytea NOT NULL CHECK (octet_length(key) = 32),
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT USAGE ON SCHEMA ml_private TO loadtest;
GRANT SELECT ON ml_private.pseudonym_key TO loadtest;

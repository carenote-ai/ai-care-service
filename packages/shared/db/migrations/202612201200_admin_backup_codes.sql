-- 202612201200_admin_backup_codes: 관리자 1회용 백업 코드 (명세 07장 4-1 `admin_backup_codes`, 5장 유일 제약, 02 F-AUTH-12, #172)
--
-- 계정마다 10개를 운영 스크립트로 발급하고, 다시 발급하면 이전 회차(batch_no)를 모두 폐기(revoked_at)합니다.
-- 원문은 저장하지 않고 code_hash(계정 번호를 섞은 SHA-256)만 둡니다. 쓴 코드는 used_at을 채우고 다시 쓰지 못합니다.
-- 쓰거나 폐기한 코드도 해시만 남기고 지우지 않습니다(7장 6 보존 기간 `[제안]`).
-- 되돌리기: 202612201200_admin_backup_codes.down.sql

CREATE TABLE admin_backup_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  user_id uuid NOT NULL,
  code_hash text NOT NULL,
  batch_no integer NOT NULL,
  used_at timestamp with time zone,
  revoked_at timestamp with time zone,
  CONSTRAINT admin_backup_codes_user_id_code_hash_key UNIQUE (user_id, code_hash),
  CONSTRAINT admin_backup_codes_batch_no_check CHECK (batch_no > 0)
);
CREATE TRIGGER admin_backup_codes_set_updated_at BEFORE UPDATE ON admin_backup_codes FOR EACH ROW EXECUTE FUNCTION set_updated_at();

ALTER TABLE admin_backup_codes ADD CONSTRAINT admin_backup_codes_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users (id);

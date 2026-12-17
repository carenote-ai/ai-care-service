-- 202612171810_recipient_devices: 대상자 폰과 대상자 폰 등록 코드 (명세 07장 4-2 `recipient_devices`·`recipient_registration_codes`, 02 F-AUTH-11, #169)
--
-- recipient_devices: 등록한 대상자 폰. 로그인 유지 기간 없이 관리자가 끊을 때까지 유지합니다(보안 확인 전, 회의1202 확인 7·28번).
--   token_id: 발급한 대상자 폰 토큰의 식별자(유일). 요청마다 이 값과 revoked_at을 DB에서 봅니다.
--   revoked_at·revoked_by: 관리자가 연결을 끊은 시각과 사람. 행은 지우지 않습니다.
-- recipient_registration_codes: 1회용 등록 코드(QR). 원문은 저장하지 않고 SHA-256 해시만 둡니다.
-- push_tokens.recipient_device_id, notifications.recipient_device_id의 외래 키도 여기서 넣습니다(#79가 칸만 만들어 둠).
-- 되돌리기: 202612171810_recipient_devices.down.sql

CREATE TABLE recipient_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  recipient_id uuid NOT NULL,
  token_id text NOT NULL,
  registered_at timestamp with time zone NOT NULL DEFAULT now(),
  revoked_at timestamp with time zone,
  revoked_by uuid,
  app_version text NOT NULL,
  last_seen_at timestamp with time zone,
  CONSTRAINT recipient_devices_token_id_key UNIQUE (token_id)
);
CREATE TRIGGER recipient_devices_set_updated_at BEFORE UPDATE ON recipient_devices FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE INDEX recipient_devices_recipient_id_idx ON recipient_devices (recipient_id, created_at DESC, id DESC);

CREATE TABLE recipient_registration_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  recipient_id uuid NOT NULL,
  code_hash text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  used_at timestamp with time zone,
  recipient_device_id uuid,
  created_by uuid NOT NULL
);
CREATE TRIGGER recipient_registration_codes_set_updated_at BEFORE UPDATE ON recipient_registration_codes FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE INDEX recipient_registration_codes_code_hash_idx ON recipient_registration_codes (code_hash);

ALTER TABLE recipient_devices ADD CONSTRAINT recipient_devices_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE recipient_devices ADD CONSTRAINT recipient_devices_revoked_by_users_id_fk FOREIGN KEY (revoked_by) REFERENCES users (id);
ALTER TABLE recipient_registration_codes ADD CONSTRAINT recipient_registration_codes_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE recipient_registration_codes ADD CONSTRAINT recipient_registration_codes_recipient_device_id_recipient_devices_id_fk FOREIGN KEY (recipient_device_id) REFERENCES recipient_devices (id);
ALTER TABLE recipient_registration_codes ADD CONSTRAINT recipient_registration_codes_created_by_users_id_fk FOREIGN KEY (created_by) REFERENCES users (id);
ALTER TABLE push_tokens ADD CONSTRAINT push_tokens_recipient_device_id_recipient_devices_id_fk FOREIGN KEY (recipient_device_id) REFERENCES recipient_devices (id);
ALTER TABLE notifications ADD CONSTRAINT notifications_recipient_device_id_recipient_devices_id_fk FOREIGN KEY (recipient_device_id) REFERENCES recipient_devices (id);

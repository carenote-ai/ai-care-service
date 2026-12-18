-- 202612171810_recipient_devices 되돌리기. 두 표와 외래 키를 지웁니다.
-- 대상자 폰 행이 있으면 지워지므로(감사 로그에는 남음) 운영 데이터 쓰기라 사람이 판단합니다. push_tokens·notifications의 recipient_device_id 값이 남아 있으면 먼저 비웁니다.
--   UPDATE push_tokens SET recipient_device_id = NULL ... 는 owner_check(user_id 또는 recipient_device_id 하나) 때문에 그 행을 지우는 것과 같습니다.
ALTER TABLE notifications DROP CONSTRAINT notifications_recipient_device_id_recipient_devices_id_fk;
ALTER TABLE push_tokens DROP CONSTRAINT push_tokens_recipient_device_id_recipient_devices_id_fk;
DROP TABLE recipient_registration_codes;
DROP TABLE recipient_devices;

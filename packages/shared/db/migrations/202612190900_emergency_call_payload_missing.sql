-- 202612190900_emergency_call_payload_missing: 신고 내용 암호화가 실패해도 신고 내용 없이 119를 접수하기 (명세 07장 emergency_calls, 03 F-ESC-07 2번, 부록 B 360번, 이슈 #306)
--
-- payload_enc를 비워 둘 수 있게 하고, 비운 사유 코드를 payload_missing_reason에 남깁니다. 사유 코드만 두고 신고 내용은 두지 않습니다.
-- 이미 있는 줄은 모두 신고 내용이 있어 그대로입니다. 칸 이름과 사유 코드(ENCRYPT_FAILED)는 명세 [제안]입니다.
-- payload_enc가 비어 있는 것과 사유가 있는 것은 함께여야 합니다(검사 제약).
-- 되돌리기: 202612190900_emergency_call_payload_missing.down.sql

ALTER TABLE emergency_calls ALTER COLUMN payload_enc DROP NOT NULL;
ALTER TABLE emergency_calls ADD COLUMN payload_missing_reason text;
ALTER TABLE emergency_calls ADD CONSTRAINT emergency_calls_payload_missing_reason_check CHECK (
  (payload_enc IS NOT NULL AND payload_missing_reason IS NULL)
  OR (payload_enc IS NULL AND payload_missing_reason ~ '^[A-Z][A-Z0-9_]{1,63}$')
);

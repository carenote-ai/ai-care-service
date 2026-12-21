-- 202612190900_emergency_call_payload_missing 되돌리기.
-- 신고 내용 없이 접수한 줄은 payload_enc를 빈 문자열로 채워 NOT NULL을 되살립니다. 빈 문자열은 복호화에 실패하므로
-- 관리자 화면(AD-061)은 "신고 내용을 볼 수 없음"으로 보입니다. 사유 칸은 사라집니다.
ALTER TABLE emergency_calls DROP CONSTRAINT emergency_calls_payload_missing_reason_check;
UPDATE emergency_calls SET payload_enc = '' WHERE payload_enc IS NULL;
ALTER TABLE emergency_calls DROP COLUMN payload_missing_reason;
ALTER TABLE emergency_calls ALTER COLUMN payload_enc SET NOT NULL;

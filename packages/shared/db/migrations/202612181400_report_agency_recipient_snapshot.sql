-- 202612181400_report_agency_recipient_snapshot: 기관 보고서의 수신 주소를 승인 때 고정하고, 실제로 보낸 주소를 전달 기록에 남김 (명세 04 F-RPT-08, 부록 B 353번, 이슈 #896)
--
-- 기관 주소(`agencies.report_email`)를 승인 뒤에 바꿔도 이미 승인한 보고서는 승인 당시의 주소로만 가야 합니다(첫 전송·재전송 모두).
--   reports.approved_agency_email: 승인한 트랜잭션에서 그때의 기관 수신 주소를 복사해 둠. NULL이면 승인 때 주소가 없었거나(기관 주소 없음)
--     이 마이그레이션 전에 승인한 보고서입니다. 값은 기관의 대표 메일 주소(개인정보 아님)이지만 로그에는 넣지 않습니다.
--   report_deliveries.recipient_address: 기관 메일 줄이 실제로 보낼(보낸) 주소. 기관 줄을 만들 때 위 값을 복사하고, 보호자 줄은 NULL입니다.
--     재전송도 이 줄의 값으로 보냅니다.
-- 두 칸 모두 NULL 허용이라 기존 행은 그대로입니다. 단 배포 순간에 이미 `APPROVED`이고 전달 줄이 아직 없는 보고서는 처리기가 첫 처리 때
--   승인 때 고정한 주소로 기관 줄을 만들므로, 아래 UPDATE가 그 보고서에만 지금의 기관 주소를 고정해 기관 전달이 빠지지 않게 합니다.
--   이미 전달 줄이 있는 보고서는 건드리지 않습니다(기관 줄의 `recipient_address`가 NULL이면 처리기가 첫 전송 때 지금의 기관 주소를 쓰고 기록합니다).
-- 되돌리기: 202612181400_report_agency_recipient_snapshot.down.sql

ALTER TABLE reports ADD COLUMN approved_agency_email text;
ALTER TABLE report_deliveries ADD COLUMN recipient_address text;

UPDATE reports r
SET approved_agency_email = (
  SELECT nullif(btrim(a.report_email), '')
  FROM recipients rc INNER JOIN agencies a ON a.id = rc.agency_id
  WHERE rc.id = r.recipient_id
)
WHERE r.status = 'APPROVED'
  AND NOT EXISTS (SELECT 1 FROM report_deliveries d WHERE d.report_id = r.id);

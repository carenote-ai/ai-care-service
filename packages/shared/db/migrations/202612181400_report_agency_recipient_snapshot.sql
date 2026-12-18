-- 202612181400_report_agency_recipient_snapshot: 기관 보고서의 수신 주소를 승인 때 고정하고, 실제로 보낸 주소를 전달 기록에 남김 (명세 04 F-RPT-08, 부록 B 353번, 이슈 #896)
--
-- 기관 주소(`agencies.report_email`)를 승인 뒤에 바꿔도 이미 승인한 보고서는 승인 당시의 주소로만 가야 합니다(첫 전송·재전송 모두).
--   reports.approved_agency_email: 승인한 트랜잭션에서 그때의 기관 수신 주소를 복사해 둠. NULL이면 승인 때 주소가 없었거나(기관 주소 없음)
--     이 마이그레이션 전에 승인한 보고서입니다. 값은 기관의 대표 메일 주소(개인정보 아님)이지만 로그에는 넣지 않습니다.
--   report_deliveries.recipient_address: 기관 메일 줄이 실제로 보낼(보낸) 주소. 기관 줄을 만들 때 위 값을 복사하고, 보호자 줄은 NULL입니다.
--     재전송도 이 줄의 값으로 보냅니다.
-- 두 칸 모두 NULL 허용이라 기존 행은 그대로이고 데이터 변환이 없습니다. 이전 승인 건은 처리기가 첫 처리 때 (기존 동작대로) 그때의 기관 주소를 씁니다.
-- 되돌리기: 202612181400_report_agency_recipient_snapshot.down.sql

ALTER TABLE reports ADD COLUMN approved_agency_email text;
ALTER TABLE report_deliveries ADD COLUMN recipient_address text;

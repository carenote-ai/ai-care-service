-- 202612181400_report_agency_recipient_snapshot 되돌리기. 고정해 둔 승인 당시의 수신 주소와 전달 기록의 보낸 주소가 사라집니다.
ALTER TABLE report_deliveries DROP COLUMN recipient_address;
ALTER TABLE reports DROP COLUMN approved_agency_email;

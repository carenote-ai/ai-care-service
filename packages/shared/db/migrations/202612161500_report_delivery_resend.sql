-- 202612161500_report_delivery_resend: 보고서 전달의 수동 재전송 횟수와 받는 사람별 한 줄 (명세 04 F-RPT-08 6·8번, 07장 `report_deliveries`, #143)
ALTER TABLE report_deliveries ADD COLUMN resend_count integer NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX report_deliveries_recipient_key ON report_deliveries (report_id, channel, (coalesce(guardian_user_id, agency_id)));

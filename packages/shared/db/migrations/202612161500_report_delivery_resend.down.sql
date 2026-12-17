-- 202612161500_report_delivery_resend 되돌리기. 색인과 칸만 지웁니다. 전달 기록 행은 지우지 않습니다.
DROP INDEX report_deliveries_recipient_key;
ALTER TABLE report_deliveries DROP COLUMN resend_count;

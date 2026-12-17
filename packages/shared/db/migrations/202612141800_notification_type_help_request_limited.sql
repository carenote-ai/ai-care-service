-- 202612141800_notification_type_help_request_limited: 알림 종류 `HELP_REQUEST_LIMITED` (명세 03 F-DET-05, 보안 SR-35, #170)
--
-- 대상자 한 명의 도움 요청이 1시간에 `help.request_max_per_hour`를 넘으면 새 사건을 만들지 않고 1차 담당자에게 일반 알림을 보냅니다.
-- 명세 알림 종류 표에 그 알림의 종류가 없어 `[제안]`으로 더합니다. 기존 행은 바뀌지 않습니다.
-- 되돌리기: 202612141800_notification_type_help_request_limited.down.sql

ALTER TABLE notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check CHECK (type IN ('INCIDENT_STEP', 'INCIDENT_GUARDIAN', 'INCIDENT_UNOBSERVED', 'INCIDENT_RECOVERED', 'INCIDENT_NO_RESPONSE', 'INCIDENT_LATE_RECORD', 'INCIDENT_NOT_RESUMED', 'INCIDENT_CLOSE_CHECK', 'INCIDENT_ESCALATED_119', 'EMERGENCY_CALL_FAILED', 'INCIDENT_CLOSED', 'DISPATCH_CHECK', 'CONTACT_VIEW_ENDING', 'SELF_CHECK', 'LYING_CHECK', 'REPORT_PENDING', 'REPORT_REJECTED', 'REPORT_DELIVERED', 'VISIT_FLAG', 'DEVICE_OFFLINE', 'DOCUMENT_EXTRACTED', 'ACCOUNT_APPROVED', 'SESSION_EXPIRING', 'ASSIGNMENT_CHANGED', 'VISIT_LOG_CHANGED', 'HELP_REQUEST_LIMITED'));

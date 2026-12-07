-- 202612071208_initial_schema: 명세 7장(v0.18)의 첫 스키마 (#79)
--
-- 만드는 표: 7장 3 가운데 아래를 뺀 32개.
--   recipient_devices·recipient_registration_codes(#169), admin_backup_codes(#172), user_absences(#194),
--   report_chunks(#165), shadow_predictions(#203), 뷰 ml_training_incidents(#201)·ml_shadow_incidents.
-- push_tokens.recipient_device_id, notifications.recipient_device_id는 컬럼만 두고 외래 키는 #169가 넣습니다.
--
-- Drizzle 스키마(packages/shared/src/db/schema)와 이 파일은 schema.db.test.ts가 대조합니다.
-- 되돌리기: 202612071208_initial_schema.down.sql

-- updated_at은 DB 시각으로 다시 씁니다. 상태 변경의 조건으로 쓰지 않습니다(공통 규약 9, 명세 7장 4-4).
CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

-- 사건·알림·보고서·감사 로그는 지우지 않습니다(명세 7장 1·6, 규약 9). 감사 로그는 고치지도 않습니다(7장 4-8).
CREATE FUNCTION reject_row_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% 행은 %할 수 없습니다', TG_TABLE_NAME, CASE TG_OP WHEN 'DELETE' THEN '삭제' ELSE '수정' END
    USING ERRCODE = 'restrict_violation';
END $$;

CREATE TABLE agencies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  sido text NOT NULL,
  sigungu text NOT NULL,
  name text NOT NULL,
  report_email text NOT NULL,
  phone text NOT NULL
);
CREATE TRIGGER agencies_set_updated_at BEFORE UPDATE ON agencies FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  login_id text NOT NULL,
  password_hash text NOT NULL,
  name text NOT NULL,
  phone_enc text NOT NULL,
  role text NOT NULL,
  status text NOT NULL,
  agency_id uuid,
  email_enc text,
  rejected_reason text,
  approved_by uuid,
  approved_at timestamp with time zone,
  failed_login_count integer NOT NULL DEFAULT 0,
  locked_until timestamp with time zone,
  terms_version text NOT NULL,
  terms_agreed_at timestamp with time zone NOT NULL,
  must_change_password boolean NOT NULL DEFAULT false,
  last_seen_at timestamp with time zone,
  deleted_at timestamp with time zone,
  CONSTRAINT users_login_id_key UNIQUE (login_id),
  CONSTRAINT users_role_check CHECK (role IN ('CARE_WORKER', 'SOCIAL_WORKER', 'GUARDIAN', 'ADMIN', 'RECIPIENT')),
  CONSTRAINT users_status_check CHECK (status IN ('PENDING', 'ACTIVE', 'REJECTED', 'SUSPENDED'))
);
CREATE TRIGGER users_set_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE login_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  user_id uuid NOT NULL,
  code_hash text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  sent_at timestamp with time zone NOT NULL,
  consumed_at timestamp with time zone
);
CREATE TRIGGER login_challenges_set_updated_at BEFORE UPDATE ON login_challenges FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE refresh_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  user_id uuid NOT NULL,
  token_hash text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  revoked_at timestamp with time zone
);
CREATE TRIGGER refresh_tokens_set_updated_at BEFORE UPDATE ON refresh_tokens FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE push_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  user_id uuid,
  recipient_device_id uuid,
  fcm_token text NOT NULL,
  platform text NOT NULL,
  last_seen_at timestamp with time zone NOT NULL DEFAULT now(),
  is_notification_enabled boolean NOT NULL,
  is_emergency_channel_enabled boolean NOT NULL,
  settings_reported_at timestamp with time zone,
  CONSTRAINT push_tokens_fcm_token_key UNIQUE (fcm_token),
  CONSTRAINT push_tokens_owner_check CHECK (num_nonnulls(user_id, recipient_device_id) = 1)
);
CREATE TRIGGER push_tokens_set_updated_at BEFORE UPDATE ON push_tokens FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE recipients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  recipient_code text NOT NULL,
  name text NOT NULL,
  birth_date date NOT NULL,
  gender text NOT NULL,
  address_region text NOT NULL,
  address_detail_enc text NOT NULL,
  address_check_required_at timestamp with time zone,
  phone_enc text,
  agency_id uuid NOT NULL,
  care_group text NOT NULL,
  benefit_type text NOT NULL,
  is_specialized_support boolean NOT NULL,
  service_start_date date NOT NULL,
  emergency_contacts_enc text NOT NULL,
  living_notes text,
  health_notes_enc text,
  sleep_start time NOT NULL,
  sleep_end time NOT NULL,
  collection_consented_at timestamp with time zone,
  health_consented_at timestamp with time zone,
  live_video_consented_at timestamp with time zone,
  is_guardian_alert_enabled boolean NOT NULL,
  status text NOT NULL,
  deleted_at timestamp with time zone,
  CONSTRAINT recipients_recipient_code_key UNIQUE (recipient_code),
  CONSTRAINT recipients_care_group_check CHECK (care_group IN ('INTENSIVE', 'GENERAL', 'POST_DISCHARGE')),
  CONSTRAINT recipients_benefit_type_check CHECK (benefit_type IN ('BASIC', 'NEAR_POOR', 'GENERAL')),
  CONSTRAINT recipients_status_check CHECK (status IN ('PREPARING', 'ACTIVE', 'INACTIVE'))
);
CREATE TRIGGER recipients_set_updated_at BEFORE UPDATE ON recipients FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE recipient_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  recipient_id uuid NOT NULL,
  user_id uuid NOT NULL,
  alert_priority integer,
  CONSTRAINT recipient_assignments_recipient_id_user_id_key UNIQUE (recipient_id, user_id),
  CONSTRAINT recipient_assignments_alert_priority_check CHECK (alert_priority IN (1, 2))
);
CREATE UNIQUE INDEX recipient_assignments_alert_priority_key ON recipient_assignments (recipient_id, alert_priority) WHERE alert_priority IS NOT NULL;
CREATE TRIGGER recipient_assignments_set_updated_at BEFORE UPDATE ON recipient_assignments FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE guardians (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  recipient_id uuid NOT NULL,
  user_id uuid NOT NULL,
  relationship text NOT NULL,
  linked_at timestamp with time zone NOT NULL,
  unlinked_at timestamp with time zone
);
CREATE TRIGGER guardians_set_updated_at BEFORE UPDATE ON guardians FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE guardian_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  recipient_id uuid NOT NULL,
  code_hash text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  used_at timestamp with time zone,
  used_by_user_id uuid,
  created_by uuid NOT NULL,
  cancelled_at timestamp with time zone
);
CREATE TRIGGER guardian_invites_set_updated_at BEFORE UPDATE ON guardian_invites FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  recipient_id uuid NOT NULL,
  location text NOT NULL,
  label text NOT NULL,
  status text NOT NULL,
  token_id text NOT NULL,
  revoked_at timestamp with time zone,
  floor_line_y numeric,
  is_demo_mode_allowed boolean NOT NULL DEFAULT false,
  app_version text NOT NULL,
  fcm_token text,
  last_heartbeat_at timestamp with time zone,
  last_battery_pct real,
  last_is_charging boolean,
  last_temperature_c real,
  last_actual_fps real,
  last_motion_at timestamp with time zone,
  is_too_dark boolean NOT NULL DEFAULT false,
  clock_skew_sec integer,
  offline_since timestamp with time zone,
  offline_notice_stage text,
  offline_notified_at timestamp with time zone,
  auth_failed_at timestamp with time zone,
  pending_event_count integer NOT NULL DEFAULT 0,
  warnings jsonb NOT NULL DEFAULT '{}'::jsonb,
  CONSTRAINT devices_location_check CHECK (location IN ('BEDROOM', 'LIVING_ROOM', 'ENTRANCE', 'KITCHEN', 'OTHER')),
  CONSTRAINT devices_status_check CHECK (status IN ('ACTIVE', 'REVOKED'))
);
CREATE TRIGGER devices_set_updated_at BEFORE UPDATE ON devices FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE device_registration_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  recipient_id uuid NOT NULL,
  location text NOT NULL,
  label text NOT NULL,
  code_hash text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  used_at timestamp with time zone,
  device_id uuid,
  created_by uuid NOT NULL,
  CONSTRAINT device_registration_codes_location_check CHECK (location IN ('BEDROOM', 'LIVING_ROOM', 'ENTRANCE', 'KITCHEN', 'OTHER'))
);
CREATE TRIGGER device_registration_codes_set_updated_at BEFORE UPDATE ON device_registration_codes FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE device_heartbeats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  device_id uuid NOT NULL,
  received_at timestamp with time zone NOT NULL,
  battery_pct real NOT NULL,
  is_charging boolean NOT NULL,
  temperature_c real,
  actual_fps real NOT NULL,
  is_camera_ok boolean NOT NULL,
  is_ws_connected boolean NOT NULL,
  is_too_dark boolean NOT NULL
);
CREATE TRIGGER device_heartbeats_set_updated_at BEFORE UPDATE ON device_heartbeats FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE activity_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  device_id uuid NOT NULL,
  recipient_id uuid NOT NULL,
  hour_start timestamp with time zone NOT NULL,
  buckets jsonb NOT NULL,
  cancelled_fall_candidates integer NOT NULL DEFAULT 0,
  CONSTRAINT activity_batches_device_id_hour_start_key UNIQUE (device_id, hour_start)
);
CREATE TRIGGER activity_batches_set_updated_at BEFORE UPDATE ON activity_batches FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE incidents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  display_no text NOT NULL,
  recipient_id uuid NOT NULL,
  type text NOT NULL,
  status text NOT NULL,
  escalation_mode text NOT NULL,
  is_test boolean NOT NULL,
  trace_id text NOT NULL,
  source_event_id uuid NOT NULL,
  detected_at timestamp with time zone NOT NULL,
  confirmed_at timestamp with time zone,
  score integer,
  features jsonb,
  verification text,
  config_version text,
  current_step integer,
  step_entered_at timestamp with time zone,
  timer_phase text,
  timer_due_at timestamp with time zone,
  call_hold_reason text,
  step1_notified_at timestamp with time zone,
  step2_notified_at timestamp with time zone,
  recheck_started_at timestamp with time zone,
  recheck_result text,
  recovered_at timestamp with time zone,
  last_frame_at timestamp with time zone,
  recheck_request_id text,
  recheck_last_seq integer,
  posture_summary text,
  posture_summary_at timestamp with time zone,
  escalated_at timestamp with time zone,
  chain_stopped_at timestamp with time zone,
  device_sent_at timestamp with time zone,
  late_by_sec integer,
  reopened_from_id uuid,
  received_at timestamp with time zone NOT NULL,
  closed_at timestamp with time zone,
  closed_by uuid,
  close_method text,
  next_incident_id uuid,
  previous_incident_id uuid,
  contact_view_until timestamp with time zone,
  contact_view_extend_count integer,
  contact_view_extended_by uuid,
  dispatch_check_count integer NOT NULL DEFAULT 0,
  outcome text,
  false_alarm_reason text,
  outcome_by uuid,
  outcome_at timestamp with time zone,
  CONSTRAINT incidents_type_check CHECK (type IN ('FALL', 'HELP_REQUEST', 'LYING_LONG')),
  CONSTRAINT incidents_status_check CHECK (status IN ('NOTIFYING_1ST', 'NOTIFYING_2ND', 'RECOVERY_PENDING', 'ESCALATED_119', 'RESOLVED', 'DISMISSED')),
  CONSTRAINT incidents_escalation_mode_check CHECK (escalation_mode IN ('CHAIN', 'CONFIRM_ONLY', 'DIRECT_119')),
  CONSTRAINT incidents_verification_check CHECK (verification IN ('OK', 'MISMATCH')),
  CONSTRAINT incidents_timer_phase_check CHECK (timer_phase IN ('READ', 'ACTION', 'RECHECK', 'UNOBSERVED', 'CALL_HOLD', 'RECOVERY_RENOTICE', 'CALL_RETRY', 'CAP_DEFERRED', 'DISPATCH_CHECK', 'CLOSE_CHECK', 'HELP_GRACE')),
  CONSTRAINT incidents_call_hold_reason_check CHECK (call_hold_reason IN ('DAILY_CAP', 'MISMATCH', 'DISPATCH_NO_REPLY')),
  CONSTRAINT incidents_recheck_result_check CHECK (recheck_result IN ('DANGER_PERSISTS', 'RECOVERED', 'UNKNOWN')),
  CONSTRAINT incidents_posture_summary_check CHECK (posture_summary IN ('LYING', 'SIT_OR_STAND', 'NOT_VISIBLE')),
  CONSTRAINT incidents_close_method_check CHECK (close_method IN ('SCREEN_ONLY', 'PHONE', 'VISIT', 'SELF_CONFIRM', 'CALL_119', 'NEW_INCIDENT')),
  CONSTRAINT incidents_outcome_check CHECK (outcome IN ('REAL_FALL', 'FALSE_ALARM', 'OTHER')),
  CONSTRAINT incidents_false_alarm_reason_check CHECK (false_alarm_reason IN ('SIT_OR_LIE', 'PICK_UP', 'CAMERA_BLOCKED', 'OTHER')),
  CONSTRAINT incidents_current_step_check CHECK (current_step IN (1, 2))
);
CREATE UNIQUE INDEX incidents_display_no_key ON incidents (display_no);
CREATE UNIQUE INDEX incidents_source_event_id_key ON incidents (source_event_id);
CREATE UNIQUE INDEX incidents_chain_active_per_recipient_key ON incidents (recipient_id) WHERE status IN ('NOTIFYING_1ST', 'NOTIFYING_2ND');
CREATE INDEX incidents_timer_due_at_open_idx ON incidents (timer_due_at) WHERE status NOT IN ('RESOLVED', 'DISMISSED');
CREATE INDEX incidents_recipient_id_detected_at_idx ON incidents (recipient_id, detected_at);
CREATE TRIGGER incidents_set_updated_at BEFORE UPDATE ON incidents FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE incident_devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  incident_id uuid NOT NULL,
  device_id uuid NOT NULL,
  event_id uuid NOT NULL,
  event_type text NOT NULL,
  detected_at timestamp with time zone NOT NULL
);
CREATE TRIGGER incident_devices_set_updated_at BEFORE UPDATE ON incident_devices FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE incident_clips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  incident_id uuid NOT NULL,
  device_id uuid NOT NULL,
  fps integer NOT NULL,
  start_at timestamp with time zone NOT NULL,
  frames jsonb NOT NULL,
  schema_version integer NOT NULL DEFAULT 1,
  landmark_model text NOT NULL DEFAULT 'mediapipe-pose-33'
);
CREATE TRIGGER incident_clips_set_updated_at BEFORE UPDATE ON incident_clips FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE incident_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  incident_id uuid NOT NULL,
  user_id uuid NOT NULL,
  action_type text NOT NULL,
  close_method text,
  memo text,
  client_request_id text NOT NULL,
  acted_at timestamp with time zone NOT NULL,
  CONSTRAINT incident_actions_client_request_id_key UNIQUE (client_request_id),
  CONSTRAINT incident_actions_action_type_check CHECK (action_type IN ('FALSE_ALARM', 'ON_SITE', 'CALL_119', 'ESCALATE_CHAIN')),
  CONSTRAINT incident_actions_close_method_check CHECK (close_method IN ('SCREEN_ONLY', 'PHONE', 'VISIT', 'SELF_CONFIRM', 'CALL_119', 'NEW_INCIDENT'))
);
CREATE TRIGGER incident_actions_set_updated_at BEFORE UPDATE ON incident_actions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE incident_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  incident_id uuid NOT NULL,
  user_id uuid NOT NULL,
  noted_at timestamp with time zone NOT NULL,
  content text NOT NULL
);
CREATE TRIGGER incident_notes_set_updated_at BEFORE UPDATE ON incident_notes FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE incident_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  incident_id uuid NOT NULL,
  kind text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamp with time zone NOT NULL,
  CONSTRAINT incident_events_kind_check CHECK (kind IN ('STEP_CHANGED', 'RECHECK', 'RECHECK_DATA_REJECTED', 'UNOBSERVED', 'CALL_HOLD', 'RECOVERED', 'RESUMED', 'LATE_RECORD', 'HELP_REQUESTED', 'SELF_CHECK', 'DISPATCH_CHECK', 'CLOSE_CHECK', 'CONTACT_VIEW_EXTENDED', 'ESCALATED_119', 'CALL_ACCEPTED', 'CALL_FAILED', 'MODE_STARTED', 'MODE_STOPPED', 'REOPENED'))
);
CREATE TRIGGER incident_events_set_updated_at BEFORE UPDATE ON incident_events FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE emergency_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  incident_id uuid NOT NULL,
  trigger text NOT NULL,
  payload_enc text NOT NULL,
  sent_at timestamp with time zone,
  result text,
  retry_count integer NOT NULL DEFAULT 0,
  accepted_at timestamp with time zone,
  accept_no text,
  recovery_notified_at timestamp with time zone,
  CONSTRAINT emergency_calls_incident_id_key UNIQUE (incident_id),
  CONSTRAINT emergency_calls_trigger_check CHECK (trigger IN ('NO_RESPONSE', 'PUSH_FAILED', 'MANUAL', 'HELP_REQUEST', 'UNOBSERVED'))
);
CREATE TRIGGER emergency_calls_set_updated_at BEFORE UPDATE ON emergency_calls FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE live_rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  incident_id uuid NOT NULL,
  room_name text NOT NULL,
  opened_at timestamp with time zone NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  closed_at timestamp with time zone,
  close_reason text,
  is_video_enabled boolean NOT NULL,
  extend_count integer NOT NULL DEFAULT 0,
  CONSTRAINT live_rooms_incident_id_key UNIQUE (incident_id)
);
CREATE TRIGGER live_rooms_set_updated_at BEFORE UPDATE ON live_rooms FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  recipient_id uuid NOT NULL,
  uploaded_by uuid NOT NULL,
  storage_key text NOT NULL,
  text_storage_key text,
  file_size integer NOT NULL,
  page_count integer,
  status text NOT NULL,
  fail_reason text,
  model_name text,
  CONSTRAINT documents_status_check CHECK (status IN ('UPLOADED', 'EXTRACTING', 'EXTRACTED', 'FAILED'))
);
CREATE TRIGGER documents_set_updated_at BEFORE UPDATE ON documents FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE visit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  recipient_id uuid NOT NULL,
  care_worker_id uuid NOT NULL,
  schema_version text NOT NULL,
  status text NOT NULL,
  source text NOT NULL,
  document_id uuid,
  visit_date date NOT NULL,
  start_time time,
  end_time time,
  service_type text,
  health text,
  meal_status text,
  meal_count integer,
  medication text,
  emotion text,
  special_note text,
  memo text,
  temperature_c real,
  systolic_bp integer,
  diastolic_bp integer,
  fall_risk_env text,
  fire_heating text,
  camera_status text,
  call_result text,
  missed_call_count integer,
  voice_abnormality text,
  address_confirmed boolean,
  extracted_values jsonb,
  review jsonb,
  confirmed_at timestamp with time zone,
  superseded_by_id uuid,
  CONSTRAINT visit_logs_status_check CHECK (status IN ('DRAFT', 'CONFIRMED', 'SUPERSEDED', 'CANCELLED')),
  CONSTRAINT visit_logs_source_check CHECK (source IN ('FORM', 'PDF'))
);
CREATE INDEX visit_logs_recipient_id_visit_date_idx ON visit_logs (recipient_id, visit_date);
CREATE TRIGGER visit_logs_set_updated_at BEFORE UPDATE ON visit_logs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  type text NOT NULL,
  recipient_id uuid NOT NULL,
  report_date date,
  incident_id uuid,
  status text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  version integer NOT NULL DEFAULT 1,
  content jsonb,
  ai_status text,
  model_name text,
  prompt_version text,
  generation_ms integer,
  has_anomaly boolean NOT NULL DEFAULT false,
  anomaly_reasons jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_test boolean NOT NULL,
  is_input_changed boolean NOT NULL DEFAULT false,
  reviewed_by uuid,
  approved_at timestamp with time zone,
  rejected_at timestamp with time zone,
  rejection_reason text,
  rejection_missing_items jsonb,
  is_agency_preview_checked boolean NOT NULL DEFAULT false,
  is_guardian_preview_checked boolean NOT NULL DEFAULT false,
  CONSTRAINT reports_incident_id_key UNIQUE (incident_id),
  CONSTRAINT reports_type_recipient_id_report_date_key UNIQUE (type, recipient_id, report_date),
  CONSTRAINT reports_type_check CHECK (type IN ('DAILY', 'INCIDENT')),
  CONSTRAINT reports_status_check CHECK (status IN ('GENERATING', 'PENDING_REVIEW', 'APPROVED', 'REJECTED', 'DELIVERED', 'DELIVERY_FAILED')),
  CONSTRAINT reports_ai_status_check CHECK (ai_status IN ('OK', 'FAILED'))
);
CREATE TRIGGER reports_set_updated_at BEFORE UPDATE ON reports FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE report_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  report_id uuid NOT NULL,
  revision integer NOT NULL,
  content jsonb NOT NULL,
  ai_draft jsonb,
  edits jsonb,
  reason text NOT NULL,
  created_by uuid,
  CONSTRAINT report_revisions_reason_check CHECK (reason IN ('GENERATED', 'EDITED', 'REGENERATED', 'REJECTED'))
);
CREATE TRIGGER report_revisions_set_updated_at BEFORE UPDATE ON report_revisions FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE report_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  report_id uuid NOT NULL,
  audience text NOT NULL,
  channel text NOT NULL,
  guardian_user_id uuid,
  agency_id uuid,
  status text NOT NULL,
  attachment_storage_key text,
  attempt_count integer NOT NULL DEFAULT 0,
  last_error text,
  delivered_at timestamp with time zone,
  read_at timestamp with time zone,
  CONSTRAINT report_deliveries_audience_check CHECK (audience IN ('INTERNAL', 'AGENCY', 'GUARDIAN')),
  CONSTRAINT report_deliveries_channel_check CHECK (channel IN ('APP_PUSH', 'EMAIL')),
  CONSTRAINT report_deliveries_status_check CHECK (status IN ('PENDING', 'DELIVERED', 'DELIVERY_FAILED')),
  CONSTRAINT report_deliveries_target_check CHECK (num_nonnulls(guardian_user_id, agency_id) = 1)
);
CREATE TRIGGER report_deliveries_set_updated_at BEFORE UPDATE ON report_deliveries FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  user_id uuid,
  recipient_device_id uuid,
  type text NOT NULL,
  channel text NOT NULL,
  incident_id uuid,
  report_id uuid,
  visit_log_id uuid,
  recipient_id uuid,
  step integer,
  status text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  ack_token_hash text,
  retry_count integer NOT NULL DEFAULT 0,
  fail_reason text,
  dlq_result text,
  CONSTRAINT notifications_type_check CHECK (type IN ('INCIDENT_STEP', 'INCIDENT_GUARDIAN', 'INCIDENT_UNOBSERVED', 'INCIDENT_RECOVERED', 'INCIDENT_NO_RESPONSE', 'INCIDENT_LATE_RECORD', 'INCIDENT_NOT_RESUMED', 'INCIDENT_CLOSE_CHECK', 'INCIDENT_ESCALATED_119', 'EMERGENCY_CALL_FAILED', 'INCIDENT_CLOSED', 'DISPATCH_CHECK', 'CONTACT_VIEW_ENDING', 'SELF_CHECK', 'LYING_CHECK', 'REPORT_PENDING', 'REPORT_REJECTED', 'REPORT_DELIVERED', 'VISIT_FLAG', 'DEVICE_OFFLINE', 'DOCUMENT_EXTRACTED', 'ACCOUNT_APPROVED', 'SESSION_EXPIRING', 'ASSIGNMENT_CHANGED', 'VISIT_LOG_CHANGED')),
  CONSTRAINT notifications_channel_check CHECK (channel IN ('EMERGENCY', 'GENERAL')),
  CONSTRAINT notifications_status_check CHECK (status IN ('QUEUED', 'SENT', 'DELIVERED', 'READ', 'ACTED', 'FAILED')),
  CONSTRAINT notifications_dlq_result_check CHECK (dlq_result IN ('ADVANCED', 'ALREADY_ADVANCED', 'STALE_HELD')),
  CONSTRAINT notifications_step_check CHECK (step IN (1, 2))
);
CREATE TRIGGER notifications_set_updated_at BEFORE UPDATE ON notifications FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE notification_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  notification_id uuid NOT NULL,
  status text NOT NULL,
  occurred_at timestamp with time zone NOT NULL,
  recorded_at timestamp with time zone NOT NULL DEFAULT now(),
  source text NOT NULL,
  CONSTRAINT notification_events_notification_id_status_key UNIQUE (notification_id, status),
  CONSTRAINT notification_events_status_check CHECK (status IN ('QUEUED', 'SENT', 'DELIVERED', 'READ', 'ACTED', 'FAILED')),
  CONSTRAINT notification_events_source_check CHECK (source IN ('API', 'WORKER', 'APP'))
);
CREATE TRIGGER notification_events_set_updated_at BEFORE UPDATE ON notification_events FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE outbox_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  queue text NOT NULL,
  message_type text NOT NULL,
  envelope jsonb NOT NULL,
  delay_sec integer NOT NULL DEFAULT 0,
  published_at timestamp with time zone,
  publish_attempts integer NOT NULL DEFAULT 0,
  last_error text,
  CONSTRAINT outbox_messages_queue_check CHECK (queue IN ('EMERGENCY', 'REPORT'))
);
CREATE INDEX outbox_messages_unpublished_idx ON outbox_messages (created_at) WHERE published_at IS NULL;
CREATE TRIGGER outbox_messages_set_updated_at BEFORE UPDATE ON outbox_messages FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE processed_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  idempotency_key text NOT NULL,
  message_type text NOT NULL,
  processed_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT processed_messages_idempotency_key_key UNIQUE (idempotency_key)
);
CREATE TRIGGER processed_messages_set_updated_at BEFORE UPDATE ON processed_messages FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  event_id uuid NOT NULL,
  actor_type text NOT NULL,
  actor_id uuid,
  action text NOT NULL,
  target_type text,
  target_id uuid,
  result text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamp with time zone NOT NULL,
  trace_id text,
  CONSTRAINT audit_logs_event_id_key UNIQUE (event_id),
  CONSTRAINT audit_logs_actor_type_check CHECK (actor_type IN ('USER', 'DEVICE', 'SYSTEM'))
);
CREATE TRIGGER audit_logs_set_updated_at BEFORE UPDATE ON audit_logs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE job_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  job_name text NOT NULL,
  run_date date NOT NULL,
  started_at timestamp with time zone NOT NULL,
  finished_at timestamp with time zone,
  result jsonb,
  CONSTRAINT job_runs_job_name_run_date_key UNIQUE (job_name, run_date)
);
CREATE TRIGGER job_runs_set_updated_at BEFORE UPDATE ON job_runs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- 외래 키. 표를 모두 만든 뒤에 겁니다(서로 가리키는 표가 있음).
ALTER TABLE users ADD CONSTRAINT users_agency_id_agencies_id_fk FOREIGN KEY (agency_id) REFERENCES agencies (id);
ALTER TABLE users ADD CONSTRAINT users_approved_by_users_id_fk FOREIGN KEY (approved_by) REFERENCES users (id);
ALTER TABLE login_challenges ADD CONSTRAINT login_challenges_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users (id);
ALTER TABLE refresh_tokens ADD CONSTRAINT refresh_tokens_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users (id);
ALTER TABLE push_tokens ADD CONSTRAINT push_tokens_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users (id);
ALTER TABLE recipients ADD CONSTRAINT recipients_agency_id_agencies_id_fk FOREIGN KEY (agency_id) REFERENCES agencies (id);
ALTER TABLE recipient_assignments ADD CONSTRAINT recipient_assignments_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE recipient_assignments ADD CONSTRAINT recipient_assignments_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users (id);
ALTER TABLE guardians ADD CONSTRAINT guardians_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE guardians ADD CONSTRAINT guardians_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users (id);
ALTER TABLE guardian_invites ADD CONSTRAINT guardian_invites_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE guardian_invites ADD CONSTRAINT guardian_invites_used_by_user_id_users_id_fk FOREIGN KEY (used_by_user_id) REFERENCES users (id);
ALTER TABLE guardian_invites ADD CONSTRAINT guardian_invites_created_by_users_id_fk FOREIGN KEY (created_by) REFERENCES users (id);
ALTER TABLE devices ADD CONSTRAINT devices_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE device_registration_codes ADD CONSTRAINT device_registration_codes_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE device_registration_codes ADD CONSTRAINT device_registration_codes_device_id_devices_id_fk FOREIGN KEY (device_id) REFERENCES devices (id);
ALTER TABLE device_registration_codes ADD CONSTRAINT device_registration_codes_created_by_users_id_fk FOREIGN KEY (created_by) REFERENCES users (id);
ALTER TABLE device_heartbeats ADD CONSTRAINT device_heartbeats_device_id_devices_id_fk FOREIGN KEY (device_id) REFERENCES devices (id);
ALTER TABLE activity_batches ADD CONSTRAINT activity_batches_device_id_devices_id_fk FOREIGN KEY (device_id) REFERENCES devices (id);
ALTER TABLE activity_batches ADD CONSTRAINT activity_batches_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE incidents ADD CONSTRAINT incidents_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE incidents ADD CONSTRAINT incidents_reopened_from_id_incidents_id_fk FOREIGN KEY (reopened_from_id) REFERENCES incidents (id);
ALTER TABLE incidents ADD CONSTRAINT incidents_closed_by_users_id_fk FOREIGN KEY (closed_by) REFERENCES users (id);
ALTER TABLE incidents ADD CONSTRAINT incidents_next_incident_id_incidents_id_fk FOREIGN KEY (next_incident_id) REFERENCES incidents (id);
ALTER TABLE incidents ADD CONSTRAINT incidents_previous_incident_id_incidents_id_fk FOREIGN KEY (previous_incident_id) REFERENCES incidents (id);
ALTER TABLE incidents ADD CONSTRAINT incidents_contact_view_extended_by_users_id_fk FOREIGN KEY (contact_view_extended_by) REFERENCES users (id);
ALTER TABLE incidents ADD CONSTRAINT incidents_outcome_by_users_id_fk FOREIGN KEY (outcome_by) REFERENCES users (id);
ALTER TABLE incident_devices ADD CONSTRAINT incident_devices_incident_id_incidents_id_fk FOREIGN KEY (incident_id) REFERENCES incidents (id);
ALTER TABLE incident_devices ADD CONSTRAINT incident_devices_device_id_devices_id_fk FOREIGN KEY (device_id) REFERENCES devices (id);
ALTER TABLE incident_clips ADD CONSTRAINT incident_clips_incident_id_incidents_id_fk FOREIGN KEY (incident_id) REFERENCES incidents (id);
ALTER TABLE incident_clips ADD CONSTRAINT incident_clips_device_id_devices_id_fk FOREIGN KEY (device_id) REFERENCES devices (id);
ALTER TABLE incident_actions ADD CONSTRAINT incident_actions_incident_id_incidents_id_fk FOREIGN KEY (incident_id) REFERENCES incidents (id);
ALTER TABLE incident_actions ADD CONSTRAINT incident_actions_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users (id);
ALTER TABLE incident_notes ADD CONSTRAINT incident_notes_incident_id_incidents_id_fk FOREIGN KEY (incident_id) REFERENCES incidents (id);
ALTER TABLE incident_notes ADD CONSTRAINT incident_notes_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users (id);
ALTER TABLE incident_events ADD CONSTRAINT incident_events_incident_id_incidents_id_fk FOREIGN KEY (incident_id) REFERENCES incidents (id);
ALTER TABLE emergency_calls ADD CONSTRAINT emergency_calls_incident_id_incidents_id_fk FOREIGN KEY (incident_id) REFERENCES incidents (id);
ALTER TABLE live_rooms ADD CONSTRAINT live_rooms_incident_id_incidents_id_fk FOREIGN KEY (incident_id) REFERENCES incidents (id);
ALTER TABLE documents ADD CONSTRAINT documents_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE documents ADD CONSTRAINT documents_uploaded_by_users_id_fk FOREIGN KEY (uploaded_by) REFERENCES users (id);
ALTER TABLE visit_logs ADD CONSTRAINT visit_logs_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE visit_logs ADD CONSTRAINT visit_logs_care_worker_id_users_id_fk FOREIGN KEY (care_worker_id) REFERENCES users (id);
ALTER TABLE visit_logs ADD CONSTRAINT visit_logs_document_id_documents_id_fk FOREIGN KEY (document_id) REFERENCES documents (id);
ALTER TABLE visit_logs ADD CONSTRAINT visit_logs_superseded_by_id_visit_logs_id_fk FOREIGN KEY (superseded_by_id) REFERENCES visit_logs (id);
ALTER TABLE reports ADD CONSTRAINT reports_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE reports ADD CONSTRAINT reports_incident_id_incidents_id_fk FOREIGN KEY (incident_id) REFERENCES incidents (id);
ALTER TABLE reports ADD CONSTRAINT reports_reviewed_by_users_id_fk FOREIGN KEY (reviewed_by) REFERENCES users (id);
ALTER TABLE report_revisions ADD CONSTRAINT report_revisions_report_id_reports_id_fk FOREIGN KEY (report_id) REFERENCES reports (id);
ALTER TABLE report_revisions ADD CONSTRAINT report_revisions_created_by_users_id_fk FOREIGN KEY (created_by) REFERENCES users (id);
ALTER TABLE report_deliveries ADD CONSTRAINT report_deliveries_report_id_reports_id_fk FOREIGN KEY (report_id) REFERENCES reports (id);
ALTER TABLE report_deliveries ADD CONSTRAINT report_deliveries_guardian_user_id_users_id_fk FOREIGN KEY (guardian_user_id) REFERENCES users (id);
ALTER TABLE report_deliveries ADD CONSTRAINT report_deliveries_agency_id_agencies_id_fk FOREIGN KEY (agency_id) REFERENCES agencies (id);
ALTER TABLE notifications ADD CONSTRAINT notifications_user_id_users_id_fk FOREIGN KEY (user_id) REFERENCES users (id);
ALTER TABLE notifications ADD CONSTRAINT notifications_incident_id_incidents_id_fk FOREIGN KEY (incident_id) REFERENCES incidents (id);
ALTER TABLE notifications ADD CONSTRAINT notifications_report_id_reports_id_fk FOREIGN KEY (report_id) REFERENCES reports (id);
ALTER TABLE notifications ADD CONSTRAINT notifications_visit_log_id_visit_logs_id_fk FOREIGN KEY (visit_log_id) REFERENCES visit_logs (id);
ALTER TABLE notifications ADD CONSTRAINT notifications_recipient_id_recipients_id_fk FOREIGN KEY (recipient_id) REFERENCES recipients (id);
ALTER TABLE notification_events ADD CONSTRAINT notification_events_notification_id_notifications_id_fk FOREIGN KEY (notification_id) REFERENCES notifications (id);

CREATE TRIGGER incidents_no_delete BEFORE DELETE ON incidents FOR EACH ROW EXECUTE FUNCTION reject_row_change();
CREATE TRIGGER notifications_no_delete BEFORE DELETE ON notifications FOR EACH ROW EXECUTE FUNCTION reject_row_change();
CREATE TRIGGER notification_events_no_delete BEFORE DELETE ON notification_events FOR EACH ROW EXECUTE FUNCTION reject_row_change();
CREATE TRIGGER reports_no_delete BEFORE DELETE ON reports FOR EACH ROW EXECUTE FUNCTION reject_row_change();
CREATE TRIGGER report_revisions_no_delete BEFORE DELETE ON report_revisions FOR EACH ROW EXECUTE FUNCTION reject_row_change();
CREATE TRIGGER report_deliveries_no_delete BEFORE DELETE ON report_deliveries FOR EACH ROW EXECUTE FUNCTION reject_row_change();
CREATE TRIGGER audit_logs_no_change BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION reject_row_change();

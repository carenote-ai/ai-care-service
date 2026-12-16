// JSON Schema로 내보낼 형식의 목록. 감지 앱(Kotlin)과 평가 세트는 내보낸 파일을 씁니다(규약 1장).
// 파일은 `pnpm --filter @ai-care/contracts schemas`로 `json-schema/`에 다시 만듭니다. 테스트가 파일이 최신인지 확인합니다.
import { z } from "zod";
import { ENUMS } from "./enums/index.js";
import { ErrorCode, ErrorResponse } from "./errors/index.js";
import { DeviceEvent, SkeletonClip } from "./messages/index.js";
import { FcmDeviceCommandData, FcmNotificationData } from "./messages/fcm.js";
import { QueueMessage } from "./messages/sqs.js";
import { WsMessage } from "./messages/websocket.js";
import { ChatAnswer, ChatLlmOutput } from "./data/chat.js";
import { Mock119Message } from "./data/mock-119.js";
import { DashboardItem, HomeSummary, TimelineEntry } from "./data/monitoring.js";
import { DailyReportContent, DailyReportLlmOutput, GuardianLlmOutput, IncidentReportContent } from "./data/report.js";
import { DocumentDetailResponse, DocumentUploadResponse, VisitLogConfirmationResponse } from "./documents/index.js";
import { DocumentExtractPayload } from "./messages/sqs.js";
import {
  VISIT_LOG_SCHEMA_VERSION,
  VisitLogAdminDetail,
  VisitLogCancellationResponse,
  VisitLogConfirmationRequest,
  VisitLogCreateRequest,
  VisitLogDetail,
  VisitLogDuplicateDetails,
  VisitLogFields,
  VisitLogListItem,
  VisitLogListQuery,
  VisitLogSaveResponse,
  VisitLogSchemaResponse,
  VisitLogUpdateRequest,
} from "./visit-log/index.js";
import {
  RecipientActivity,
  RecipientAdminDetail,
  RecipientAssignment,
  RecipientAssignmentsReplaceRequest,
  RecipientCreateRequest,
  GuardianRecipientListItem,
  RecipientDetail,
  RecipientListItem,
  RecipientStaffDetail,
  RecipientUpdateRequest,
} from "./recipients/index.js";
import {
  ActionRequest,
  ActionResponse,
  ContactViewExtensionResponse,
  StateConfirmationResponse,
  EmergencyCallDetail,
  EmergencyCallListItem,
  EmergencyCallListQuery,
  IncidentClipsResponse,
  IncidentDetail,
  IncidentListItem,
  IncidentListQuery,
  IncidentOutcomeRequest,
} from "./incidents/index.js";
import {
  EmergencyBandResponse,
  FailedNotificationListItem,
  FailedNotificationListQuery,
  NotificationEventRequest,
  NotificationEventResponse,
} from "./notifications/index.js";
import { PushTokenRegisterRequest, PushTokenRegisterResponse, PushTokenUpdateRequest, PushTokenUpdateResponse } from "./push-tokens/index.js";
import {
  AdminReportDetail,
  ReportApprovalResponse,
  ReportBulkApprovalRequest,
  ReportBulkApprovalResponse,
  ReportDeliveriesResponse,
  ReportDetail,
  ReportEditRequest,
  ReportListItem,
  ReportListQuery,
  ReportPreviewQuery,
  ReportPreviewResponse,
  ReportResendResponse,
  ReportRevisionsResponse,
} from "./reports/index.js";
import { AgencyCreateRequest, AgencyListItem, AgencyOption, AgencyUpdateRequest } from "./agencies/index.js";
import {
  DetectionSettingsResponse,
  FallSensitivityResponse,
  FallSensitivityUpdateRequest,
  LlmModelSettingsResponse,
  LlmModelTaskSetting,
  LlmModelUpdateRequest,
} from "./settings/index.js";
import { MockFallInProgressDetails, MockFallRequest, MockFallResponse, MockFallTargetsResponse } from "./mock-falls/index.js";
import {
  AdminDeviceListItem,
  DeviceConfigResponse,
  DeviceStateResponse,
  DeviceListItem,
  DeviceRegistrationCodeCreateRequest,
  DeviceRegistrationCodeCreateResponse,
  DeviceRegistrationCodeStatusResponse,
  DeviceRegistrationQrPayload,
  DeviceRegistrationRequest,
  DeviceRegistrationResponse,
  DeviceRevocationResponse,
  DeviceShadowModelResponse,
  DeviceUpdateRequest,
} from "./devices/index.js";
import {
  ReapplicationRequest,
  SignupResponse,
  StaffSignupRequest,
  GuardianSignupRequest,
  GuardianSignupResponse,
  UserApprovalRequest,
  UserApprovalResponse,
  UserListItem,
} from "./users/index.js";
import { AuditLogListItem, AuditLogListQuery } from "./audit-logs/index.js";
import { GuardianInviteCreateResponse, GuardianInviteListItem, RecipientGuardian } from "./guardians/index.js";
import { LoginRequest, LoginResponse, LogoutRequest, Me, TokenRefreshRequest, TokenRefreshResponse } from "./auth/index.js";

/** 파일 이름(확장자 없음) → 스키마. */
export const JSON_SCHEMAS: Record<string, z.ZodType> = {
  "device-event": DeviceEvent,
  "skeleton-clip": SkeletonClip,
  "queue-message": QueueMessage,
  "ws-message": WsMessage,
  "fcm-notification-data": FcmNotificationData,
  "fcm-device-command-data": FcmDeviceCommandData,
  "error-code": ErrorCode,
  "error-response": ErrorResponse,
  "daily-report-content": DailyReportContent,
  "incident-report-content": IncidentReportContent,
  "daily-report-llm-output": DailyReportLlmOutput,
  "guardian-llm-output": GuardianLlmOutput,
  "dashboard-item": DashboardItem,
  "home-summary": HomeSummary,
  "timeline-entry": TimelineEntry,
  "mock-119-message": Mock119Message,
  "chat-llm-output": ChatLlmOutput,
  "chat-answer": ChatAnswer,
  "visit-log": VisitLogFields,
  "document-upload-response": DocumentUploadResponse,
  "document-detail-response": DocumentDetailResponse,
  "visit-log-confirmation-response": VisitLogConfirmationResponse,
  "visit-log-confirmation-request": VisitLogConfirmationRequest,
  "visit-log-create-request": VisitLogCreateRequest,
  "visit-log-update-request": VisitLogUpdateRequest,
  "visit-log-save-response": VisitLogSaveResponse,
  "visit-log-detail": VisitLogDetail,
  "visit-log-cancellation-response": VisitLogCancellationResponse,
  "visit-log-duplicate-details": VisitLogDuplicateDetails,
  "visit-log-schema-response": VisitLogSchemaResponse,
  "visit-log-list-query": VisitLogListQuery,
  "visit-log-list-item": VisitLogListItem,
  "visit-log-admin-detail": VisitLogAdminDetail,
  "document-extract-payload": DocumentExtractPayload,
  "login-request": LoginRequest,
  "login-response": LoginResponse,
  "token-refresh-request": TokenRefreshRequest,
  "token-refresh-response": TokenRefreshResponse,
  "logout-request": LogoutRequest,
  me: Me,
  "recipient-list-item": RecipientListItem,
  "guardian-recipient-list-item": GuardianRecipientListItem,
  "recipient-detail": RecipientDetail,
  "recipient-admin-detail": RecipientAdminDetail,
  "recipient-staff-detail": RecipientStaffDetail,
  "recipient-activity": RecipientActivity,
  "recipient-create-request": RecipientCreateRequest,
  "recipient-update-request": RecipientUpdateRequest,
  "recipient-assignment": RecipientAssignment,
  "recipient-assignments-replace-request": RecipientAssignmentsReplaceRequest,
  "device-registration-code-create-request": DeviceRegistrationCodeCreateRequest,
  "device-registration-code-create-response": DeviceRegistrationCodeCreateResponse,
  "device-registration-code-status-response": DeviceRegistrationCodeStatusResponse,
  "device-registration-qr-payload": DeviceRegistrationQrPayload,
  "device-registration-request": DeviceRegistrationRequest,
  "device-registration-response": DeviceRegistrationResponse,
  "device-list-item": DeviceListItem,
  "admin-device-list-item": AdminDeviceListItem,
  "device-update-request": DeviceUpdateRequest,
  "device-revocation-response": DeviceRevocationResponse,
  "device-config-response": DeviceConfigResponse,
  "device-state-response": DeviceStateResponse,
  "device-shadow-model-response": DeviceShadowModelResponse,
  "incident-list-query": IncidentListQuery,
  "incident-list-item": IncidentListItem,
  "incident-detail": IncidentDetail,
  "incident-clips-response": IncidentClipsResponse,
  "contact-view-extension-response": ContactViewExtensionResponse,
  "state-confirmation-response": StateConfirmationResponse,
  "action-request": ActionRequest,
  "action-response": ActionResponse,
  "incident-outcome-request": IncidentOutcomeRequest,
  "notification-event-request": NotificationEventRequest,
  "notification-event-response": NotificationEventResponse,
  "emergency-band-response": EmergencyBandResponse,
  "emergency-call-list-query": EmergencyCallListQuery,
  "emergency-call-list-item": EmergencyCallListItem,
  "emergency-call-detail": EmergencyCallDetail,
  "failed-notification-list-query": FailedNotificationListQuery,
  "failed-notification-list-item": FailedNotificationListItem,
  "push-token-register-request": PushTokenRegisterRequest,
  "push-token-register-response": PushTokenRegisterResponse,
  "push-token-update-request": PushTokenUpdateRequest,
  "push-token-update-response": PushTokenUpdateResponse,
  "report-list-query": ReportListQuery,
  "report-list-item": ReportListItem,
  "report-detail": ReportDetail,
  "report-approval-response": ReportApprovalResponse,
  "report-edit-request": ReportEditRequest,
  "report-revisions-response": ReportRevisionsResponse,
  "report-preview-query": ReportPreviewQuery,
  "report-preview-response": ReportPreviewResponse,
  "report-bulk-approval-request": ReportBulkApprovalRequest,
  "report-bulk-approval-response": ReportBulkApprovalResponse,
  "report-deliveries-response": ReportDeliveriesResponse,
  "report-resend-response": ReportResendResponse,
  "admin-report-detail": AdminReportDetail,
  "audit-log-list-query": AuditLogListQuery,
  "audit-log-list-item": AuditLogListItem,
  "user-list-item": UserListItem,
  "staff-signup-request": StaffSignupRequest,
  "guardian-signup-request": GuardianSignupRequest,
  "guardian-signup-response": GuardianSignupResponse,
  "guardian-invite-create-response": GuardianInviteCreateResponse,
  "guardian-invite-list-item": GuardianInviteListItem,
  "recipient-guardian": RecipientGuardian,
  "reapplication-request": ReapplicationRequest,
  "signup-response": SignupResponse,
  "user-approval-request": UserApprovalRequest,
  "user-approval-response": UserApprovalResponse,
  "agency-option": AgencyOption,
  "agency-list-item": AgencyListItem,
  "agency-create-request": AgencyCreateRequest,
  "agency-update-request": AgencyUpdateRequest,
  "mock-fall-targets-response": MockFallTargetsResponse,
  "mock-fall-request": MockFallRequest,
  "mock-fall-response": MockFallResponse,
  "mock-fall-in-progress-details": MockFallInProgressDetails,
  "detection-settings-response": DetectionSettingsResponse,
  "llm-model-settings-response": LlmModelSettingsResponse,
  "llm-model-task-setting": LlmModelTaskSetting,
  "llm-model-update-request": LlmModelUpdateRequest,
  "fall-sensitivity-response": FallSensitivityResponse,
  "fall-sensitivity-update-request": FallSensitivityUpdateRequest,
  enums: z.object(Object.fromEntries(Object.entries(ENUMS).map(([name, schema]) => [name, schema]))),
};

/** 파일 이름 → JSON Schema 객체. 날짜·시각은 문자열 형식(`format`)으로 나옵니다. */
export function toJsonSchemas(): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, schema] of Object.entries(JSON_SCHEMAS)) {
    const json = z.toJSONSchema(schema, { target: "draft-2020-12", unrepresentable: "any", io: "input" }) as Record<string, unknown>;
    out[name] = { $id: `ai-care/contracts/${name}.schema.json`, title: name, ...(name === "visit-log" ? { version: VISIT_LOG_SCHEMA_VERSION } : {}), ...json };
  }
  return out;
}

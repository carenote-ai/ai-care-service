// 상태값(enum)의 단일 기준. 값은 공통 규약 4장과 상세 기능 명세서 1장 4-4가 원본입니다.
// 코드에 문자열을 직접 쓰지 않고 여기의 값을 가져다 씁니다.
import { z } from "zod";

// ── 공통 규약 4-1 ~ 4-5 ────────────────────────────────────────────────

/** 사건 상태 (규약 4-1, 명세 1장 4-1). `DETECTED`는 쓰지 않습니다(풀스택 결정 2026-12-04). */
export const IncidentStatus = z.enum(["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119", "RESOLVED", "DISMISSED"]);
export type IncidentStatus = z.infer<typeof IncidentStatus>;

/** 알림 전달 상태, 수신자 1명 기준 (규약 4-2, 명세 1장 4-2). */
export const NotificationStatus = z.enum(["QUEUED", "SENT", "DELIVERED", "READ", "ACTED", "FAILED"]);
export type NotificationStatus = z.infer<typeof NotificationStatus>;

/** 조치 종류 (규약 4-3). `ESCALATE_CHAIN`은 누움 확인 요청을 낙상 체인으로 전환합니다(F-INC-08). */
export const ActionType = z.enum(["FALSE_ALARM", "ON_SITE", "CALL_119", "ESCALATE_CHAIN"]);
export type ActionType = z.infer<typeof ActionType>;

/** 보고서 상태 (규약 4-4, 명세 1장 4-3). */
export const ReportStatus = z.enum(["GENERATING", "PENDING_REVIEW", "APPROVED", "REJECTED", "DELIVERED", "DELIVERY_FAILED"]);
export type ReportStatus = z.infer<typeof ReportStatus>;

/** 사용자 역할 (규약 4-5). `RECIPIENT`는 대상자 폰 토큰으로만 인증합니다(명세 1장 1). */
export const Role = z.enum(["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN", "ADMIN", "RECIPIENT"]);
export type Role = z.infer<typeof Role>;

// ── 명세 1장 4-4 ───────────────────────────────────────────────────────

export const IncidentType = z.enum(["FALL", "HELP_REQUEST", "LYING_LONG"]);
export type IncidentType = z.infer<typeof IncidentType>;

/** 사건의 알림 방식. `DELAYED`는 없앴습니다(회의1202 확인 8). */
export const EscalationMode = z.enum(["CHAIN", "CONFIRM_ONLY", "DIRECT_119"]);
export type EscalationMode = z.infer<typeof EscalationMode>;

/** 사건의 다음 동작(`incidents.timer_phase`)이자 `ESCALATION_TIMER.payload.phase`. `REALERT`는 없앴습니다. */
export const EscalationPhase = z.enum([
  "READ",
  "ACTION",
  "RECHECK",
  "UNOBSERVED",
  "CALL_HOLD",
  "RECOVERY_RENOTICE",
  "CALL_RETRY",
  "CAP_DEFERRED",
  "DISPATCH_CHECK",
  "CLOSE_CHECK",
  "HELP_GRACE",
]);
export type EscalationPhase = z.infer<typeof EscalationPhase>;

/** 사건을 끝낸 수단 (회의1202 3·37번). */
export const CloseMethod = z.enum(["SCREEN_ONLY", "PHONE", "VISIT", "SELF_CONFIRM", "CALL_119", "NEW_INCIDENT"]);
export type CloseMethod = z.infer<typeof CloseMethod>;

/** 사건 모드의 자세 요약 (회의1202 40번). */
export const PostureSummary = z.enum(["LYING", "SIT_OR_STAND", "NOT_VISIBLE"]);
export type PostureSummary = z.infer<typeof PostureSummary>;

export const IncidentOutcome = z.enum(["REAL_FALL", "FALSE_ALARM", "OTHER"]);
export type IncidentOutcome = z.infer<typeof IncidentOutcome>;

export const FalseAlarmReason = z.enum(["SIT_OR_LIE", "PICK_UP", "CAMERA_BLOCKED", "OTHER"]);
export type FalseAlarmReason = z.infer<typeof FalseAlarmReason>;

export const RecheckResult = z.enum(["DANGER_PERSISTS", "RECOVERED", "UNKNOWN"]);
export type RecheckResult = z.infer<typeof RecheckResult>;

/** 관리자 모의 낙상의 각본 (명세 F-ADM-05, 1장 4-4, 부록 B 295번). `LYING`은 재확인을 위험 지속으로, `RECOVER`는 회복으로 판정합니다. */
export const MockFallScenario = z.enum(["LYING", "RECOVER"]);
export type MockFallScenario = z.infer<typeof MockFallScenario>;

/**
 * 관리자가 LLM 모델 별칭을 고르는 단위 (명세 F-ADM-04, 1장 4-4, 부록 B 283번). 앞의 둘은 `packages/shared/src/documents/llm.ts`의 값 그대로이고
 * `CHAT`(보고서 챗봇)은 이 enum에서 더합니다. v0.19 `[제안]`. 코드 쪽 `LlmTask`를 이 enum으로 바꾸는 일은 #417이 합니다.
 */
export const LlmTask = z.enum(["DOCUMENT_EXTRACT", "DAILY_REPORT", "CHAT"]);
export type LlmTask = z.infer<typeof LlmTask>;

/** 모의 119 접수 사유. */
export const EmergencyCallTrigger = z.enum(["NO_RESPONSE", "PUSH_FAILED", "MANUAL", "HELP_REQUEST", "UNOBSERVED"]);
export type EmergencyCallTrigger = z.infer<typeof EmergencyCallTrigger>;

export const Posture = z.enum(["STANDING", "SITTING", "LYING", "UNKNOWN"]);
export type Posture = z.infer<typeof Posture>;

/** 누움 감지 기준. */
export const LyingRule = z.enum(["FLOOR", "NON_BEDROOM", "DAYTIME", "SLEEP_BEDROOM", "AFTER_RECOVERY"]);
export type LyingRule = z.infer<typeof LyingRule>;

export const CameraLocation = z.enum(["BEDROOM", "LIVING_ROOM", "ENTRANCE", "KITCHEN", "OTHER"]);
export type CameraLocation = z.infer<typeof CameraLocation>;

export const UserStatus = z.enum(["PENDING", "ACTIVE", "REJECTED", "SUSPENDED"]);
export type UserStatus = z.infer<typeof UserStatus>;

export const RecipientStatus = z.enum(["PREPARING", "ACTIVE", "INACTIVE"]);
export type RecipientStatus = z.infer<typeof RecipientStatus>;

/** `ACTIVE`로 바꾸기 위한 조건 가운데 못 채운 것 (F-RCP-02 1·7번, F-RCP-03 3·5번, 명세 1장 2·4-4, 부록 B 356번). */
export const ActivationMissing = z.enum([
  /** 1차·2차 담당자와 사회복지사 1명 이상이 배정돼 있지 않음 */
  "ASSIGNMENT",
  "COLLECTION_CONSENT",
  "HEALTH_CONSENT",
  /** 온라인 감지 폰이 1대도 없음 */
  "ONLINE_DEVICE",
  /** 1·2차 가운데 "수신 가능"이 아닌 담당자가 있음 */
  "ALERT_UNREACHABLE",
]);
export type ActivationMissing = z.infer<typeof ActivationMissing>;

/** 기기 상태. 온라인 여부는 heartbeat로 계산하므로 값에 없습니다. */
export const DeviceStatus = z.enum(["ACTIVE", "REVOKED"]);
export type DeviceStatus = z.infer<typeof DeviceStatus>;

/** Android 알림 채널. */
export const NotificationChannel = z.enum(["EMERGENCY", "GENERAL"]);
export type NotificationChannel = z.infer<typeof NotificationChannel>;

/** 알림 종류. `INCIDENT_REALERT`·`INCIDENT_DELAYED`는 없앴습니다(회의1202 3번, 확인 8). */
export const NotificationType = z.enum([
  "INCIDENT_STEP",
  "INCIDENT_GUARDIAN",
  "INCIDENT_UNOBSERVED",
  "INCIDENT_RECOVERED",
  "INCIDENT_NO_RESPONSE",
  "INCIDENT_LATE_RECORD",
  "INCIDENT_NOT_RESUMED",
  "INCIDENT_CLOSE_CHECK",
  "INCIDENT_ESCALATED_119",
  "EMERGENCY_CALL_FAILED",
  "INCIDENT_CLOSED",
  "DISPATCH_CHECK",
  "CONTACT_VIEW_ENDING",
  "SELF_CHECK",
  "LYING_CHECK",
  "REPORT_PENDING",
  "REPORT_REJECTED",
  "REPORT_DELIVERED",
  "VISIT_FLAG",
  "DEVICE_OFFLINE",
  "DOCUMENT_EXTRACTED",
  "ACCOUNT_APPROVED",
  "SESSION_EXPIRING",
  "ASSIGNMENT_CHANGED",
  "VISIT_LOG_CHANGED",
  // 도움 요청 1시간 상한을 넘었을 때 1차 담당자에게 가는 일반 알림(F-DET-05, 보안 SR-35, #170). 명세 표에 없던 값이라 `[제안]`입니다.
  "HELP_REQUEST_LIMITED",
  // 대상자가 서버 판단으로 자동으로 운영 중이 됐을 때 1·2차 담당자에게 가는 일반 알림(F-RCP-02 7번, 부록 B 356번 `[제안]`, #944·#953).
  "RECIPIENT_ACTIVATED",
]);
export type NotificationType = z.infer<typeof NotificationType>;

export const VisitLogStatus = z.enum(["DRAFT", "CONFIRMED", "SUPERSEDED", "CANCELLED"]);
export type VisitLogStatus = z.infer<typeof VisitLogStatus>;

export const VisitLogSource = z.enum(["FORM", "PDF"]);
export type VisitLogSource = z.infer<typeof VisitLogSource>;

export const DocumentStatus = z.enum(["UPLOADED", "EXTRACTING", "EXTRACTED", "FAILED"]);
export type DocumentStatus = z.infer<typeof DocumentStatus>;

export const ReportType = z.enum(["DAILY", "INCIDENT"]);
export type ReportType = z.infer<typeof ReportType>;

export const ReportAudience = z.enum(["INTERNAL", "AGENCY", "GUARDIAN"]);
export type ReportAudience = z.infer<typeof ReportAudience>;

export const DeliveryChannel = z.enum(["APP_PUSH", "EMAIL"]);
export type DeliveryChannel = z.infer<typeof DeliveryChannel>;

/** 수신자별 전달 결과. 값 이름은 인프라 문서 3.11에 맞춥니다. */
export const DeliveryStatus = z.enum(["PENDING", "DELIVERED", "DELIVERY_FAILED"]);
export type DeliveryStatus = z.infer<typeof DeliveryStatus>;

/** 대상구분. */
export const CareGroup = z.enum(["INTENSIVE", "GENERAL", "POST_DISCHARGE"]);
export type CareGroup = z.infer<typeof CareGroup>;

/** 수급여부. */
export const BenefitType = z.enum(["BASIC", "NEAR_POOR", "GENERAL"]);
export type BenefitType = z.infer<typeof BenefitType>;

/** 보고서 챗봇 응답 종류 (명세 v0.13, 6장 8-8). */
export const ChatAnswerType = z.enum(["ANSWERED", "NOT_FOUND", "AGGREGATE_REDIRECT", "LLM_UNAVAILABLE"]);
export type ChatAnswerType = z.infer<typeof ChatAnswerType>;

// ── 명세 다른 장에서 값 목록을 정한 것 ──────────────────────────────────

/** 119 보류 이유 `incidents.call_hold_reason` (명세 7장 4-4, 부록 B 89번). */
export const CallHoldReason = z.enum(["DAILY_CAP", "MISMATCH", "DISPATCH_NO_REPLY"]);
export type CallHoldReason = z.infer<typeof CallHoldReason>;

/**
 * 사건 이력 종류 `incident_events.kind` (명세 7장, 부록 B 202번의 `REOPENED`).
 * 테이블은 #79가 만들고, 값은 여기에만 둡니다.
 */
export const IncidentEventKind = z.enum([
  "STEP_CHANGED",
  "RECHECK",
  "RECHECK_DATA_REJECTED",
  "UNOBSERVED",
  "CALL_HOLD",
  "RECOVERED",
  "RESUMED",
  "LATE_RECORD",
  "HELP_REQUESTED",
  "SELF_CHECK",
  "DISPATCH_CHECK",
  "CLOSE_CHECK",
  "CONTACT_VIEW_EXTENDED",
  "ESCALATED_119",
  "CALL_ACCEPTED",
  "CALL_FAILED",
  "MODE_STARTED",
  "MODE_STOPPED",
  "REOPENED",
]);
export type IncidentEventKind = z.infer<typeof IncidentEventKind>;

/** 원본 enum 이름 → 값 목록. 문서와 값을 비교하는 테스트와 JSON Schema 내보내기가 씁니다. */
export const ENUMS = {
  IncidentStatus,
  NotificationStatus,
  ActionType,
  ReportStatus,
  Role,
  IncidentType,
  EscalationMode,
  EscalationPhase,
  CloseMethod,
  PostureSummary,
  IncidentOutcome,
  FalseAlarmReason,
  RecheckResult,
  MockFallScenario,
  LlmTask,
  EmergencyCallTrigger,
  Posture,
  LyingRule,
  CameraLocation,
  UserStatus,
  RecipientStatus,
  ActivationMissing,
  DeviceStatus,
  NotificationChannel,
  NotificationType,
  VisitLogStatus,
  VisitLogSource,
  DocumentStatus,
  ReportType,
  ReportAudience,
  DeliveryChannel,
  DeliveryStatus,
  CareGroup,
  BenefitType,
  ChatAnswerType,
  CallHoldReason,
  IncidentEventKind,
} as const;

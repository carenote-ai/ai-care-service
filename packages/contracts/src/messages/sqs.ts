// SQS 메시지 (규약 6장, 명세 6장 4). `payload`에는 개인정보 없이 ID만 넣습니다.
import { z } from "zod";
import { EscalationPhase, ReportType } from "../enums/index.js";
import { DateOnly, DateTime, Uuid } from "../common.js";

export const QUEUES = {
  EMERGENCY: "ai-care-emergency",
  REPORT: "ai-care-report",
} as const;

export const MessageType = z.enum([
  "PUSH_SEND",
  "ESCALATION_TIMER",
  "INCIDENT_CLOSED",
  "LIVE_ROOM_CLOSE",
  "LINK_EXPIRE",
  "REPORT_GENERATE",
  "REPORT_DELIVER",
  "DOCUMENT_EXTRACT",
  "REPORT_REJECTION_ANALYZE",
  "REPORT_INDEX",
]);
export type MessageType = z.infer<typeof MessageType>;

/**
 * 메시지 종류별 현재 `version`. `payload`의 뜻이 바뀌면 올리고,
 * 워커는 이전 버전도 한동안 처리합니다(규약 6-1, 회의1202 14번).
 */
export const MESSAGE_VERSIONS = {
  PUSH_SEND: 1,
  ESCALATION_TIMER: 1,
  INCIDENT_CLOSED: 1,
  LIVE_ROOM_CLOSE: 1,
  LINK_EXPIRE: 1,
  REPORT_GENERATE: 1,
  REPORT_DELIVER: 1,
  DOCUMENT_EXTRACT: 1,
  REPORT_REJECTION_ANALYZE: 1,
  REPORT_INDEX: 1,
} as const satisfies Record<MessageType, number>;

// ── payload ────────────────────────────────────────────────────────────

/** 체인 단계 1·2. */
export const Step = z.union([z.literal(1), z.literal(2)]);
export type Step = z.infer<typeof Step>;

/** `PUSH_SEND`의 수신자 종류. */
export const PushTarget = z.enum(["ASSIGNEE", "GUARDIAN", "GENERAL"]);
export type PushTarget = z.infer<typeof PushTarget>;

/**
 * `step`은 체인의 단계 발송에만 싣고 나머지는 `null`입니다(부록 B 170번).
 * DLQ 처리기는 `step`이 있고 `target`이 `ASSIGNEE`인 메시지만 2차 전이·119 전환 대상으로 봅니다.
 * 대상자 폰의 본인 확인은 `target` `GENERAL`, `step` 없음(부록 B 186번).
 */
export const PushSendPayload = z.looseObject({
  notificationId: Uuid,
  step: Step.nullable(),
  target: PushTarget,
});
export type PushSendPayload = z.infer<typeof PushSendPayload>;

export const EscalationTimerPayload = z.looseObject({
  step: Step,
  phase: EscalationPhase,
  seq: z.number().int().nonnegative(),
  dueAt: DateTime,
});
export type EscalationTimerPayload = z.infer<typeof EscalationTimerPayload>;

export const IncidentClosedPayload = z.looseObject({ incidentId: Uuid });
export type IncidentClosedPayload = z.infer<typeof IncidentClosedPayload>;

/** `LIVE_ROOM_CLOSE`·`LINK_EXPIRE`. 꺼냈을 때 방의 만료 시각이 이 값보다 뒤면(연장됨) 버립니다. */
export const LiveRoomExpirePayload = z.looseObject({
  liveRoomId: Uuid,
  expectedExpiresAt: DateTime,
});
export type LiveRoomExpirePayload = z.infer<typeof LiveRoomExpirePayload>;

export const ReportGeneratePayload = z.discriminatedUnion("reportType", [
  z.looseObject({ reportType: z.literal(ReportType.enum.DAILY), recipientId: Uuid, date: DateOnly, revision: z.number().int().positive() }),
  z.looseObject({ reportType: z.literal(ReportType.enum.INCIDENT), incidentId: Uuid, revision: z.number().int().positive() }),
]);
export type ReportGeneratePayload = z.infer<typeof ReportGeneratePayload>;

export const ReportDeliverPayload = z.looseObject({ reportId: Uuid });
export type ReportDeliverPayload = z.infer<typeof ReportDeliverPayload>;

export const DocumentExtractPayload = z.looseObject({ documentId: Uuid });
export type DocumentExtractPayload = z.infer<typeof DocumentExtractPayload>;

export const ReportRejectionAnalyzePayload = z.looseObject({ reportId: Uuid, revision: z.number().int().positive() });
export type ReportRejectionAnalyzePayload = z.infer<typeof ReportRejectionAnalyzePayload>;

/** 색인 대상 전달본. 기관용은 색인하지 않습니다. */
export const ReportIndexAudience = z.enum(["INTERNAL", "GUARDIAN"]);
export type ReportIndexAudience = z.infer<typeof ReportIndexAudience>;

export const ReportIndexPayload = z.looseObject({
  reportId: Uuid,
  revision: z.number().int().positive(),
  audience: ReportIndexAudience,
  /** 보호자용만. 원본은 `null`. */
  guardianUserId: Uuid.nullable(),
});
export type ReportIndexPayload = z.infer<typeof ReportIndexPayload>;

// ── 봉투 ───────────────────────────────────────────────────────────────

const envelope = {
  messageId: Uuid,
  version: z.number().int().positive(),
  idempotencyKey: z.string().min(1),
  traceId: z.string().min(1),
  incidentId: Uuid.nullable(),
  createdAt: DateTime,
};

const message = <T extends MessageType, P extends z.ZodType>(type: T, payload: P) =>
  z.looseObject({ ...envelope, type: z.literal(type), payload });

export const PushSendMessage = message("PUSH_SEND", PushSendPayload);
export const EscalationTimerMessage = message("ESCALATION_TIMER", EscalationTimerPayload);
export const IncidentClosedMessage = message("INCIDENT_CLOSED", IncidentClosedPayload);
export const LiveRoomCloseMessage = message("LIVE_ROOM_CLOSE", LiveRoomExpirePayload);
export const LinkExpireMessage = message("LINK_EXPIRE", LiveRoomExpirePayload);
export const ReportGenerateMessage = message("REPORT_GENERATE", ReportGeneratePayload);
export const ReportDeliverMessage = message("REPORT_DELIVER", ReportDeliverPayload);
export const DocumentExtractMessage = message("DOCUMENT_EXTRACT", DocumentExtractPayload);
export const ReportRejectionAnalyzeMessage = message("REPORT_REJECTION_ANALYZE", ReportRejectionAnalyzePayload);
export const ReportIndexMessage = message("REPORT_INDEX", ReportIndexPayload);

export const QueueMessage = z.discriminatedUnion("type", [
  PushSendMessage,
  EscalationTimerMessage,
  IncidentClosedMessage,
  LiveRoomCloseMessage,
  LinkExpireMessage,
  ReportGenerateMessage,
  ReportDeliverMessage,
  DocumentExtractMessage,
  ReportRejectionAnalyzeMessage,
  ReportIndexMessage,
]);
export type QueueMessage = z.infer<typeof QueueMessage>;

// ── 중복 방지 키 (규약 6-1, 명세 6장 4) ─────────────────────────────────
// 키에는 메시지 종류를 넣습니다. 시각은 ISO 8601 문자열을 그대로 씁니다.

export const idempotencyKey = {
  pushSend: (notificationId: string) => `PUSH_SEND:${notificationId}`,
  /** `READ`·`ACTION`은 결정 `010`의 형식, 그 밖의 `phase`도 같은 형식입니다. */
  escalationTimer: (incidentId: string, step: Step, phase: EscalationPhase) => `ESCALATION_TIMER:${incidentId}:${step}:${phase}`,
  incidentClosed: (incidentId: string) => `INCIDENT_CLOSED:${incidentId}`,
  liveRoomClose: (liveRoomId: string, expiresAt: string) => `LIVE_ROOM_CLOSE:${liveRoomId}:${expiresAt}`,
  linkExpire: (liveRoomId: string, expiresAt: string) => `LINK_EXPIRE:${liveRoomId}:${expiresAt}`,
  reportGenerateDaily: (recipientId: string, date: string, revision: number) => `REPORT_GENERATE:DAILY:${recipientId}:${date}:${revision}`,
  reportGenerateIncident: (incidentId: string, revision: number) => `REPORT_GENERATE:INCIDENT:${incidentId}:${revision}`,
  /** `round`는 전달 회차(처음 1, 재전송마다 1씩). */
  reportDeliver: (reportId: string, round: number) => `REPORT_DELIVER:${reportId}:${round}`,
  documentExtract: (documentId: string) => `DOCUMENT_EXTRACT:${documentId}`,
  reportRejectionAnalyze: (reportId: string, revision: number) => `REPORT_REJECTION_ANALYZE:${reportId}:${revision}`,
  reportIndex: (reportId: string, revision: number, audience: ReportIndexAudience, guardianUserId: string | null) =>
    `REPORT_INDEX:${reportId}:${revision}:${audience}:${guardianUserId ?? "-"}`,
} as const;

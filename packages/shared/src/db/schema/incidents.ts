// 7장 4-4 사건.
import {
  ActionType,
  CallHoldReason,
  CloseMethod,
  EmergencyCallTrigger,
  EscalationMode,
  EscalationPhase,
  FalseAlarmReason,
  IncidentEventKind,
  IncidentOutcome,
  IncidentStatus,
  IncidentType,
  MockFallScenario,
  PostureSummary,
  RecheckResult,
} from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { boolean, check, index, integer, jsonb, type AnyPgColumn, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";
import { baseColumns, ts, values } from "./columns.js";
import { devices } from "./devices.js";
import { recipients } from "./recipients.js";
import { Verification } from "./values.js";

/** 체인이 진행 중인 상태. 대상자마다 이 상태의 사건은 하나뿐입니다 (7장 5). */
export const CHAIN_ACTIVE_STATUSES = ["NOTIFYING_1ST", "NOTIFYING_2ND"] as const satisfies readonly IncidentStatus[];

/** 끝난 사건의 상태. 주기 점검의 `timer_due_at` 색인에서 뺍니다. */
export const CLOSED_INCIDENT_STATUSES = ["RESOLVED", "DISMISSED"] as const satisfies readonly IncidentStatus[];

/**
 * 사건. 상태는 `WHERE id = … AND status = …` 조건부 업데이트로만 바꿉니다.
 * 행을 지우지 않습니다.
 */
export const incidents = pgTable(
  "incidents",
  {
    ...baseColumns(),
    /** 화면 표시 번호 `{종류}-{한국 시간 YYYYMMDD}-{순번 4자리}` (부록 B 243번) */
    displayNo: text("display_no").notNull(),
    recipientId: uuid("recipient_id")
      .notNull()
      .references(() => recipients.id),
    type: text("type", { enum: values(IncidentType) }).notNull(),
    status: text("status", { enum: values(IncidentStatus) }).notNull(),
    escalationMode: text("escalation_mode", { enum: values(EscalationMode) }).notNull(),
    isTest: boolean("is_test").notNull(),
    /** 처음 한 번만 만듦 */
    traceId: text("trace_id").notNull(),
    /**
     * 사건을 만든 기기(`devices.id`). 사건을 만든 이벤트(`incident_devices`에서 `event_id` = `source_event_id`인 행)의 기기와 같습니다.
     * 기기가 없는 사건(도움 요청, F-DET-05)은 null입니다(7장 4-4, 부록 B 321번).
     */
    sourceDeviceId: uuid("source_device_id").references(() => devices.id),
    /** 사건을 만든 기기 이벤트 ID. 기기가 만든 무작위 UUID라 기기와 함께 묶어 중복을 막습니다. */
    sourceEventId: uuid("source_event_id").notNull(),
    detectedAt: ts("detected_at").notNull(),
    /** 도움 요청처럼 확정 단계가 없는 사건은 null */
    confirmedAt: ts("confirmed_at"),
    score: integer("score"),
    features: jsonb("features"),
    /** 서버 최종 확인 결과. 확인하지 않는 사건(도움 요청)은 null */
    verification: text("verification", { enum: values(Verification) }),
    /** 감지 당시 설정 버전. 기기 감지가 아닌 사건은 null */
    configVersion: text("config_version"),
    currentStep: integer("current_step"),
    /** 지금 단계에 들어간 시각. 확인 타이머의 기준 */
    stepEnteredAt: ts("step_entered_at"),
    timerPhase: text("timer_phase", { enum: values(EscalationPhase) }),
    /** 주기 점검은 이 값을 DB 시각으로 비교합니다. */
    timerDueAt: ts("timer_due_at"),
    callHoldReason: text("call_hold_reason", { enum: values(CallHoldReason) }),
    step1NotifiedAt: ts("step1_notified_at"),
    step2NotifiedAt: ts("step2_notified_at"),
    recheckStartedAt: ts("recheck_started_at"),
    recheckResult: text("recheck_result", { enum: values(RecheckResult) }),
    recoveredAt: ts("recovered_at"),
    lastFrameAt: ts("last_frame_at"),
    recheckRequestId: text("recheck_request_id"),
    recheckLastSeq: integer("recheck_last_seq"),
    postureSummary: text("posture_summary", { enum: values(PostureSummary) }),
    postureSummaryAt: ts("posture_summary_at"),
    escalatedAt: ts("escalated_at"),
    /** 값이 있으면 뒤의 낙상이 병합되지 않고 새 사건이 됨 */
    chainStoppedAt: ts("chain_stopped_at"),
    deviceSentAt: ts("device_sent_at"),
    lateBySec: integer("late_by_sec"),
    reopenedFromId: uuid("reopened_from_id").references((): AnyPgColumn => incidents.id),
    /** 서버가 감지 이벤트를 받은 시각 */
    receivedAt: ts("received_at").notNull(),
    closedAt: ts("closed_at"),
    closedBy: uuid("closed_by").references(() => users.id),
    closeMethod: text("close_method", { enum: values(CloseMethod) }),
    nextIncidentId: uuid("next_incident_id").references((): AnyPgColumn => incidents.id),
    previousIncidentId: uuid("previous_incident_id").references((): AnyPgColumn => incidents.id),
    contactViewUntil: ts("contact_view_until"),
    contactViewExtendCount: integer("contact_view_extend_count"),
    contactViewExtendedBy: uuid("contact_view_extended_by").references(() => users.id),
    /** "가는 중" 답으로 다시 물은 횟수 */
    dispatchCheckCount: integer("dispatch_check_count").notNull().default(0),
    outcome: text("outcome", { enum: values(IncidentOutcome) }),
    falseAlarmReason: text("false_alarm_reason", { enum: values(FalseAlarmReason) }),
    outcomeBy: uuid("outcome_by").references(() => users.id),
    outcomeAt: ts("outcome_at"),
    /**
     * 관리자 모의 낙상(F-ADM-05)으로 만든 사건의 각본과 누른 관리자(7장 4-4, 부록 B 296번). 값이 있으면 모의 사건이고,
     * 재확인은 각본 값으로 판정하며 "상태를 볼 수 없음"·일일 리포트·잘못된 자동 신고 집계·판단 보조 뷰에서 뺍니다. 둘 다 있거나 둘 다 없습니다.
     */
    mockFallScenario: text("mock_fall_scenario", { enum: values(MockFallScenario) }),
    mockFallRequestedBy: uuid("mock_fall_requested_by").references(() => users.id),
  },
  (t) => [
    uniqueIndex("incidents_display_no_key").on(t.displayNo),
    uniqueIndex("incidents_source_device_id_source_event_id_key").on(t.sourceDeviceId, t.sourceEventId),
    uniqueIndex("incidents_chain_active_per_recipient_key")
      .on(t.recipientId)
      .where(sql`status IN ('NOTIFYING_1ST', 'NOTIFYING_2ND')`),
    index("incidents_timer_due_at_open_idx").on(t.timerDueAt).where(sql`status NOT IN ('RESOLVED', 'DISMISSED')`),
    index("incidents_recipient_id_detected_at_idx").on(t.recipientId, t.detectedAt),
    check("incidents_current_step_check", sql`current_step IN (1, 2)`),
    check("incidents_mock_fall_pair_check", sql`(mock_fall_scenario IS NULL) = (mock_fall_requested_by IS NULL)`),
  ],
);

/** 사건을 감지한 카메라 (병합, 추가 감지). */
export const incidentDevices = pgTable("incident_devices", {
  ...baseColumns(),
  incidentId: uuid("incident_id")
    .notNull()
    .references(() => incidents.id),
  deviceId: uuid("device_id")
    .notNull()
    .references(() => devices.id),
  eventId: uuid("event_id").notNull(),
  eventType: text("event_type").notNull(),
  detectedAt: ts("detected_at").notNull(),
  /**
   * 그 감지 이벤트의 섀도 낙상 모델 결과 `shadowModel`의 `version`·`score`(7장 4-4, 03 F-DET-02, 부록 B 319번).
   * 보내지 않은 이벤트, 형식이 어긋나 버린 값, 누움 이벤트는 null입니다. 기록용이라 경보·의심 점수·119·서버 재계산은 읽지 않습니다.
   */
  shadowModel: jsonb("shadow_model").$type<{ version: string | null; score: number | null }>(),
});

/** 직전 10초 좌표. 영상이 아니라 좌표입니다. */
export const incidentClips = pgTable("incident_clips", {
  ...baseColumns(),
  incidentId: uuid("incident_id")
    .notNull()
    .references(() => incidents.id),
  deviceId: uuid("device_id")
    .notNull()
    .references(() => devices.id),
  fps: integer("fps").notNull(),
  startAt: ts("start_at").notNull(),
  frames: jsonb("frames").notNull(),
  schemaVersion: integer("schema_version").notNull().default(1),
  landmarkModel: text("landmark_model").notNull().default("mediapipe-pose-33"),
});

export const incidentActions = pgTable("incident_actions", {
  ...baseColumns(),
  incidentId: uuid("incident_id")
    .notNull()
    .references(() => incidents.id),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  actionType: text("action_type", { enum: values(ActionType) }).notNull(),
  closeMethod: text("close_method", { enum: values(CloseMethod) }),
  memo: text("memo"),
  /** 조치 멱등 */
  clientRequestId: text("client_request_id").notNull().unique("incident_actions_client_request_id_key"),
  actedAt: ts("acted_at").notNull(),
});

export const incidentNotes = pgTable("incident_notes", {
  ...baseColumns(),
  incidentId: uuid("incident_id")
    .notNull()
    .references(() => incidents.id),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id),
  /** 메모가 가리키는 시각 */
  notedAt: ts("noted_at").notNull(),
  content: text("content").notNull(),
});

/** 사건 이력. 기록은 #100의 함수 하나로만 합니다. `detail`에 개인정보를 넣지 않습니다. */
export const incidentEvents = pgTable("incident_events", {
  ...baseColumns(),
  incidentId: uuid("incident_id")
    .notNull()
    .references(() => incidents.id),
  kind: text("kind", { enum: values(IncidentEventKind) }).notNull(),
  detail: jsonb("detail").notNull().default({}),
  occurredAt: ts("occurred_at").notNull(),
});

/** 모의 119 접수. 사건당 1건. */
export const emergencyCalls = pgTable("emergency_calls", {
  ...baseColumns(),
  incidentId: uuid("incident_id")
    .notNull()
    .unique("emergency_calls_incident_id_key")
    .references(() => incidents.id),
  trigger: text("trigger", { enum: values(EmergencyCallTrigger) }).notNull(),
  /** 신고 내용. 암호화 (`purpose=emergency_call`). 암호화가 실패해 신고 내용 없이 접수한 줄만 비어 있습니다(#306). */
  payloadEnc: text("payload_enc"),
  /** `payloadEnc`가 비어 있는 사유 코드(`ENCRYPT_FAILED`). 신고 내용이 있으면 null */
  payloadMissingReason: text("payload_missing_reason"),
  /** 아래 셋은 모의 119(Discord 웹훅) 호출 결과. 호출 전에는 비어 있습니다. */
  sentAt: ts("sent_at"),
  result: text("result"),
  retryCount: integer("retry_count").notNull().default(0),
  acceptedAt: ts("accepted_at"),
  /** Discord 메시지 ID */
  acceptNo: text("accept_no"),
  recoveryNotifiedAt: ts("recovery_notified_at"),
});

/** 실시간 열람 시간과 영상 방. 사건당 1건. */
export const liveRooms = pgTable("live_rooms", {
  ...baseColumns(),
  incidentId: uuid("incident_id")
    .notNull()
    .unique("live_rooms_incident_id_key")
    .references(() => incidents.id),
  roomName: text("room_name").notNull(),
  openedAt: ts("opened_at").notNull(),
  expiresAt: ts("expires_at").notNull(),
  closedAt: ts("closed_at"),
  closeReason: text("close_reason"),
  isVideoEnabled: boolean("is_video_enabled").notNull(),
  extendCount: integer("extend_count").notNull().default(0),
});

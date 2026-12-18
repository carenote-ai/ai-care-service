// 7장 4-5 알림·메시지, 4-8 운영.
import { NotificationChannel, NotificationStatus, NotificationType } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { check, date, index, integer, jsonb, pgTable, text, unique, uuid } from "drizzle-orm/pg-core";
import { users } from "./accounts.js";
import { baseColumns, ts, values } from "./columns.js";
import { incidents } from "./incidents.js";
import { recipients } from "./recipients.js";
import { reports } from "./reports.js";
import { visitLogs } from "./visits.js";
import { AuditActorType, DlqResult, NotificationEventSource, OutboxQueue } from "./values.js";

/**
 * 알림 1건 (수신자 1명 기준). 행을 지우지 않습니다.
 * `recipient_device_id`의 외래 키는 마이그레이션 `202612171810_recipient_devices`가 넣습니다(#169).
 */
export const notifications = pgTable(
  "notifications",
  {
    ...baseColumns(),
    /** 대상자 폰에 보내는 알림은 null */
    userId: uuid("user_id").references(() => users.id),
    recipientDeviceId: uuid("recipient_device_id"),
    type: text("type", { enum: values(NotificationType) }).notNull(),
    channel: text("channel", { enum: values(NotificationChannel) }).notNull(),
    incidentId: uuid("incident_id").references(() => incidents.id),
    reportId: uuid("report_id").references(() => reports.id),
    visitLogId: uuid("visit_log_id").references(() => visitLogs.id),
    recipientId: uuid("recipient_id").references(() => recipients.id),
    /** 체인 단계 (1·2). 보호자·일반 알림은 null */
    step: integer("step"),
    status: text("status", { enum: values(NotificationStatus) }).notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    /** 도착 보고용 토큰(알림 1건 전용)의 해시 */
    ackTokenHash: text("ack_token_hash"),
    retryCount: integer("retry_count").notNull().default(0),
    failReason: text("fail_reason"),
    dlqResult: text("dlq_result", { enum: values(DlqResult) }),
  },
  () => [check("notifications_step_check", sql`step IN (1, 2)`)],
);

/** 알림 상태 이력. 같은 상태는 처음 시각만 남깁니다. */
export const notificationEvents = pgTable(
  "notification_events",
  {
    ...baseColumns(),
    notificationId: uuid("notification_id")
      .notNull()
      .references(() => notifications.id),
    status: text("status", { enum: values(NotificationStatus) }).notNull(),
    occurredAt: ts("occurred_at").notNull(),
    recordedAt: ts("recorded_at").notNull().defaultNow(),
    source: text("source", { enum: values(NotificationEventSource) }).notNull(),
  },
  (t) => [unique("notification_events_notification_id_status_key").on(t.notificationId, t.status)],
);

export const outboxMessages = pgTable(
  "outbox_messages",
  {
    ...baseColumns(),
    queue: text("queue", { enum: values(OutboxQueue) }).notNull(),
    messageType: text("message_type").notNull(),
    /** 공통 봉투 */
    envelope: jsonb("envelope").notNull(),
    delaySec: integer("delay_sec").notNull().default(0),
    publishedAt: ts("published_at"),
    publishAttempts: integer("publish_attempts").notNull().default(0),
    lastError: text("last_error"),
  },
  (t) => [index("outbox_messages_unpublished_idx").on(t.createdAt).where(sql`published_at IS NULL`)],
);

/** 중복 방지 키. 처리 성공과 같은 트랜잭션으로 기록합니다 (`010` 3절). */
export const processedMessages = pgTable("processed_messages", {
  ...baseColumns(),
  idempotencyKey: text("idempotency_key").notNull().unique("processed_messages_idempotency_key_key"),
  messageType: text("message_type").notNull(),
  processedAt: ts("processed_at").notNull().defaultNow(),
});

/** 감사 로그. 수정·삭제하지 않습니다. `detail`에 개인정보 값을 넣지 않습니다. */
export const auditLogs = pgTable("audit_logs", {
  ...baseColumns(),
  /** 비상 기록을 옮길 때 중복을 막습니다. */
  eventId: uuid("event_id").notNull().unique("audit_logs_event_id_key"),
  actorType: text("actor_type", { enum: values(AuditActorType) }).notNull(),
  /** 시스템 동작은 null */
  actorId: uuid("actor_id"),
  action: text("action").notNull(),
  targetType: text("target_type"),
  targetId: uuid("target_id"),
  result: text("result").notNull(),
  detail: jsonb("detail").notNull().default({}),
  /** 본 시각 그대로. 늦게 옮긴 사실은 `detail`에 둡니다. */
  occurredAt: ts("occurred_at").notNull(),
  traceId: text("trace_id"),
});

/** 정기 작업 실행 기록. 같은 날 두 번 실행하지 않습니다. */
export const jobRuns = pgTable(
  "job_runs",
  {
    ...baseColumns(),
    jobName: text("job_name").notNull(),
    runDate: date("run_date").notNull(),
    startedAt: ts("started_at").notNull(),
    finishedAt: ts("finished_at"),
    result: jsonb("result"),
  },
  (t) => [unique("job_runs_job_name_run_date_key").on(t.jobName, t.runDate)],
);

/** 서버 생존 신호. 신호 사이가 길면 그 사이를 서버가 꺼져 있던 시간으로 보고 가동률 분모에서 뺍니다(F-DEV-04, #766). */
export const serverAliveMarks = pgTable(
  "server_alive_marks",
  {
    ...baseColumns(),
    processId: text("process_id").notNull(),
    aliveAt: ts("alive_at").notNull().defaultNow(),
  },
  (t) => [index("server_alive_marks_alive_at_idx").on(t.aliveAt)],
);

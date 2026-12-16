import { randomBytes, randomUUID } from "node:crypto";
import { idempotencyKey, type EscalationPhase, type PushTarget, type QueueMessage, type Step } from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuditLog } from "../audit/log.js";
import { createFieldCipher } from "../crypto/field-cipher.js";
import { createAuditStore } from "../db/audit-store.js";
import * as schema from "../db/schema/index.js";
import { createEmergencyCall, emergencyCallPolicyFromConfig } from "../emergency-call/report.js";
import { FakeMock119Transport } from "../emergency-call/webhook.js";
import type { EmergencyCallRequest, EmergencyCallResult } from "../emergency-call/report.js";
import { createLogger } from "../logger.js";
import type { OpsAlertInput } from "../ops-alert/catalog.js";
import { createEnvelope } from "../queue/envelope.js";
import type { ReceivedMessage } from "../queue/sqs.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createRecipient, createUser } from "../queue/test-fixtures.js";
import { CALL_HOLD_ALERT_NOTIFICATIONS_KEY, createCallCapGate } from "./call-gate.js";
import { CALL_HOLD_END_REASON } from "./call-hold-unreached.js";
import { createDlqPhaseRegistry, dlqProcessedKey, processDlqMessage, type DlqProcessorDeps } from "./dlq.js";
import type { EscalationPhaseHandler, EscalationPhaseRegistry } from "./phase-registry.js";
import { NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY } from "./recheck-handlers.js";

// DLQ 처리기(명세 03 F-ESC-04 DLQ 처리 표, #106). 실제 DB(임시)와 가짜 SQS로 처리 표의 각 줄을 확인합니다.

const { emergencyCalls, incidents, notifications, processedMessages, incidentEvents, outboxMessages, recipientAssignments, recipients } = schema;

describe.skipIf(!TEST_DB_URL)("DLQ 처리기 (#106)", () => {
  let env: QueueTestEnv;
  const lines: string[] = [];

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });

  async function incidentIn(status: "NOTIFYING_1ST" | "NOTIFYING_2ND") {
    const { agency, user } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    const incident = await createIncident(env.db, recipient.id, status);
    const step = status === "NOTIFYING_1ST" ? 1 : 2;
    const [row] = await env.db.update(incidents).set({ currentStep: step, timerPhase: "READ", timerDueAt: new Date(Date.now() + 60_000) }).where(eq(incidents.id, incident.id)).returning();
    return { incident: row!, user };
  }

  async function notificationFor(incidentId: string, userId: string | null, step: Step | null, status: "QUEUED" | "SENT" | "FAILED" = "QUEUED") {
    const [row] = await env.db
      .insert(notifications)
      .values({ userId, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId, step, status, title: "알림", body: "본문" })
      .returning();
    return row!;
  }

  function pushMessage(input: { incidentId: string; notificationId: string; step: Step | null; target?: PushTarget; createdAt?: Date }): QueueMessage {
    return createEnvelope({
      type: "PUSH_SEND",
      idempotencyKey: idempotencyKey.pushSend(input.notificationId),
      traceId: `trace-${randomUUID()}`,
      incidentId: input.incidentId,
      payload: { notificationId: input.notificationId, step: input.step, target: input.target ?? "ASSIGNEE" },
      ...(input.createdAt ? { now: input.createdAt } : {}),
    });
  }

  function received(message: QueueMessage | string): ReceivedMessage {
    return { sqsMessageId: randomUUID(), receiptHandle: `rh-${randomUUID()}`, body: typeof message === "string" ? message : JSON.stringify(message), receiveCount: 1 };
  }

  /** DLQ 처리기가 직접 실행하는 타이머 처리기 묶음(`dlq-handler`의 `main.ts`와 같은 것) */
  const stepRegistry = () =>
    createDlqPhaseRegistry({
      alert: config.alert,
      logger: createLogger({ service: "test", write: (line) => lines.push(line) }),
      sendOpsAlert: async () => ({ status: "SENT", attempts: 1 }),
    });

  function makeDeps(overrides: Partial<DlqProcessorDeps> = {}) {
    const alerts: OpsAlertInput[] = [];
    const deleted: string[] = [];
    const sent: { queue: string; body: string }[] = [];
    const reports: EmergencyCallRequest[] = [];
    // 보내기(`send`)는 DLQ 처리기가 쓰지 않습니다. 긴급 큐에 다시 넣지 않는지(#522) 보려고 받아 둡니다.
    const sqs = {
      delete: async (_queue: string, handle: string) => {
        deleted.push(handle);
      },
      send: async (queue: string, body: string) => {
        sent.push({ queue, body });
      },
    };
    const deps: DlqProcessorDeps = {
      db: env.db,
      outbox: env.outbox,
      sqs,
      alert: config.alert,
      logger: createLogger({ service: "test", write: (line) => lines.push(line) }),
      sendOpsAlert: async (input) => {
        alerts.push(input);
        return { status: "SENT", attempts: 1 };
      },
      report119: async (_outbox, request): Promise<EmergencyCallResult> => {
        reports.push(request);
        return { kind: "ACCEPTED", incidentId: request.incidentId, acceptNo: null, attempts: 1 };
      },
      registry: stepRegistry(),
      ...overrides,
    };
    return { deps, alerts, deleted, sent, reports };
  }

  async function notificationRow(id: string) {
    const [row] = await env.db.select().from(notifications).where(eq(notifications.id, id));
    return row!;
  }

  it("1차 담당자 발송 실패는 2차로 넘기고 2차 확인 타이머를 아웃박스에 넣고, 알림을 FAILED·ADVANCED로 남기고 운영에 한 번 알린다", async () => {
    const { incident, user } = await incidentIn("NOTIFYING_1ST");
    const n = await notificationFor(incident.id, user.id, 1);
    const message = pushMessage({ incidentId: incident.id, notificationId: n.id, step: 1 });
    const r = received(message);
    const { deps, alerts, deleted, reports } = makeDeps();

    expect(await processDlqMessage(deps, r)).toEqual({ kind: "HANDLED", reason: "ADVANCED_TO_SECOND" });

    const [after] = await env.db.select().from(incidents).where(eq(incidents.id, incident.id));
    expect(after).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "READ" });
    const events = await env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incident.id), eq(incidentEvents.kind, "STEP_CHANGED")));
    expect(events[0]?.detail).toMatchObject({ reason: "PUSH_FAILED", fromStep: 1, toStep: 2 });
    const timers = await env.db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "ESCALATION_TIMER"));
    expect(timers.some((row) => (row.envelope as QueueMessage).incidentId === incident.id)).toBe(true);
    expect(await notificationRow(n.id)).toMatchObject({ status: "FAILED", dlqResult: "ADVANCED", retryCount: 1 });
    expect(alerts).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", subjectId: incident.id, messageType: "PUSH_SEND", stage: 1, reason: "ADVANCED_TO_SECOND" })]);
    expect(deleted).toEqual([r.receiptHandle]);
    expect(reports).toEqual([]);
  });

  it("DLQ 처리기 2대가 같은 메시지를 받아도 한 번만 처리하고 한 번만 알린다", async () => {
    const { incident, user } = await incidentIn("NOTIFYING_1ST");
    const n = await notificationFor(incident.id, user.id, 1);
    const message = pushMessage({ incidentId: incident.id, notificationId: n.id, step: 1 });
    const a = makeDeps();
    const b = makeDeps();
    const results = await Promise.all([processDlqMessage(a.deps, received(message)), processDlqMessage(b.deps, received(message))]);
    expect(results.map((result) => result.kind).sort()).toEqual(["DUPLICATE", "HANDLED"]);
    expect(a.alerts.length + b.alerts.length).toBe(1);
    expect(a.deleted.length + b.deleted.length).toBe(2);
    const keys = await env.db.select().from(processedMessages).where(eq(processedMessages.idempotencyKey, dlqProcessedKey(message.messageId)));
    expect(keys).toHaveLength(1);
    const changes = await env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incident.id), eq(incidentEvents.kind, "STEP_CHANGED")));
    expect(changes).toHaveLength(1);
  });

  it("사건이 이미 2차로 넘어갔으면 1차 발송 실패는 ALREADY_ADVANCED로 남긴다", async () => {
    const { incident, user } = await incidentIn("NOTIFYING_2ND");
    const n = await notificationFor(incident.id, user.id, 1);
    const { deps, alerts } = makeDeps();
    expect(await processDlqMessage(deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 1 })))).toEqual({
      kind: "HANDLED",
      reason: "ALREADY_ADVANCED",
    });
    expect(await notificationRow(n.id)).toMatchObject({ status: "FAILED", dlqResult: "ALREADY_ADVANCED" });
    expect(alerts[0]).toMatchObject({ reason: "ALREADY_ADVANCED" });
  });

  it("만든 지 stale_message_min이 넘은 단계 발송은 넘기지 않고 STALE_HELD로 남긴다", async () => {
    for (const step of [1, 2] as const) {
      const { incident, user } = await incidentIn(step === 1 ? "NOTIFYING_1ST" : "NOTIFYING_2ND");
      const n = await notificationFor(incident.id, user.id, step);
      const old = new Date(Date.now() - (config.alert.stale_message_min * 60 + 60) * 1000);
      const { deps, reports } = makeDeps();
      expect(await processDlqMessage(deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step, createdAt: old })))).toEqual({
        kind: "HANDLED",
        reason: "STALE_HELD",
      });
      const [after] = await env.db.select().from(incidents).where(eq(incidents.id, incident.id));
      expect(after!.status).toBe(incident.status);
      expect(reports).toEqual([]);
      expect(await notificationRow(n.id)).toMatchObject({ status: "FAILED", dlqResult: "STALE_HELD" });
    }
  });

  it("2차 담당자 발송 실패는 사유 PUSH_FAILED로 119 접수 공통 함수를 부르고 발송 실패 119 알림을 보낸다", async () => {
    const { incident, user } = await incidentIn("NOTIFYING_2ND");
    const n = await notificationFor(incident.id, user.id, 2);
    const { deps, alerts, reports, deleted } = makeDeps();
    expect(await processDlqMessage(deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 })))).toEqual({
      kind: "HANDLED",
      reason: "ESCALATED_119",
    });
    expect(reports).toEqual([{ incidentId: incident.id, trigger: "PUSH_FAILED", isRejectedInCallHold: true }]);
    expect(await notificationRow(n.id)).toMatchObject({ status: "FAILED", dlqResult: "ADVANCED" });
    expect(alerts).toEqual([expect.objectContaining({ kind: "EMERGENCY_CALL_BY_SEND_FAILURE", stage: 2, reason: "ESCALATED_119" })]);
    expect(deleted).toHaveLength(1);
  });

  it("2차 발송 실패에서 접수 함수가 보류(HELD)하면 CALL_HELD로, 이미 넘어갔으면(NOT_IN_STEP) ALREADY_ADVANCED로 남긴다", async () => {
    for (const [reason, expected] of [
      ["HELD", "CALL_HELD"],
      ["NOT_IN_STEP", "ALREADY_ADVANCED"],
    ] as const) {
      const { incident, user } = await incidentIn("NOTIFYING_2ND");
      const n = await notificationFor(incident.id, user.id, 2);
      const { deps } = makeDeps({ report119: async () => ({ kind: "NO_CHANGE", reason }) });
      expect(await processDlqMessage(deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: expected });
      expect((await notificationRow(n.id)).dlqResult).toBe(expected === "CALL_HELD" ? "ADVANCED" : "ALREADY_ADVANCED");
    }
  });

  it("119 접수 함수가 꺼져 있거나 처리 중 오류가 나면 DLQ에 남기고(지우지 않음) 운영에 알린다", async () => {
    const { incident, user } = await incidentIn("NOTIFYING_2ND");
    const n = await notificationFor(incident.id, user.id, 2);
    const message = pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 });
    const off = makeDeps({ report119: null });
    expect(await processDlqMessage(off.deps, received(message))).toEqual({ kind: "KEPT" });
    expect(off.deleted).toEqual([]);
    expect(off.alerts).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", reason: "CALL_FUNCTION_OFF" })]);
    const keys = await env.db.select().from(processedMessages).where(eq(processedMessages.idempotencyKey, dlqProcessedKey(message.messageId)));
    expect(keys).toEqual([]);

    const broken = makeDeps({ report119: async () => Promise.reject(new Error("db down")) });
    expect(await processDlqMessage(broken.deps, received(message))).toEqual({ kind: "KEPT" });
    expect(broken.alerts[0]).toMatchObject({ reason: "PROCESSING_FAILED" });

    // 접수 함수가 돌아오면 다시 받은 같은 메시지를 처리합니다.
    const ok = makeDeps();
    expect(await processDlqMessage(ok.deps, received(message))).toEqual({ kind: "HANDLED", reason: "ESCALATED_119" });
  });

  it("보호자 알림 발송 실패는 체인에 영향 없이 알림만 FAILED로 남긴다", async () => {
    const { incident } = await incidentIn("NOTIFYING_1ST");
    const n = await notificationFor(incident.id, null, null);
    const { deps, alerts, reports } = makeDeps();
    expect(await processDlqMessage(deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: null, target: "GUARDIAN" })))).toEqual({
      kind: "HANDLED",
      reason: "NO_CHAIN_EFFECT",
    });
    expect((await notificationRow(n.id)).status).toBe("FAILED");
    const [after] = await env.db.select().from(incidents).where(eq(incidents.id, incident.id));
    expect(after!.status).toBe("NOTIFYING_1ST");
    expect(reports).toEqual([]);
    expect(alerts[0]).toMatchObject({ reason: "NO_CHAIN_EFFECT", stage: null });
  });

  describe("DLQ에 온 타이머 (#522, 명세 03 F-ESC-04 \"DLQ에 들어온 타이머를 다시 처리하는 방법과 횟수\", 부록 B 31·71번)", () => {
    /** 지금 사건의 타이머(다음 동작·단계·마감이 사건과 같음) */
    function currentTimer(incident: typeof incidents.$inferSelect) {
      return createEnvelope({
        type: "ESCALATION_TIMER",
        idempotencyKey: idempotencyKey.escalationTimer(incident.id, incident.currentStep as Step, incident.timerPhase!),
        traceId: incident.traceId,
        incidentId: incident.id,
        payload: { step: incident.currentStep as Step, phase: incident.timerPhase!, seq: 0, dueAt: incident.timerDueAt!.toISOString() },
      });
    }

    /** 등록표의 처리기를 몇 번 불렀는지 셉니다. */
    function countingRegistry(registry: EscalationPhaseRegistry) {
      const calls: EscalationPhase[] = [];
      const wrapped: Partial<Record<EscalationPhase, EscalationPhaseHandler>> = {};
      for (const [phase, handler] of Object.entries(registry) as [EscalationPhase, EscalationPhaseHandler][]) {
        wrapped[phase] = (input) => {
          calls.push(phase);
          return handler(input);
        };
      }
      return { registry: wrapped as EscalationPhaseRegistry, calls };
    }

    it("긴급 큐에 다시 넣지 않고 타이머 처리 함수를 1번 실행해 사건을 다음 단계로 넘긴다(긴급 워커 없이)", async () => {
      const { incident } = await incidentIn("NOTIFYING_1ST");
      const timer = currentTimer(incident);
      const counted = countingRegistry(stepRegistry());
      const { deps, sent, alerts, deleted, reports } = makeDeps({ registry: counted.registry });
      expect(await processDlqMessage(deps, received(timer))).toEqual({ kind: "HANDLED", reason: "TIMER_RERUN" });
      expect(sent).toEqual([]);
      expect(counted.calls).toEqual(["READ"]);
      const [after] = await env.db.select().from(incidents).where(eq(incidents.id, incident.id));
      expect(after).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "READ" });
      const changes = await env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incident.id), eq(incidentEvents.kind, "STEP_CHANGED")));
      expect(changes).toHaveLength(1);
      expect(changes[0]!.detail).toMatchObject({ reason: "READ_TIMEOUT", fromStep: 1, toStep: 2 });
      // 다음 단계 타이머는 아웃박스로 긴급 큐에 갑니다(재투입이 아니라 처리 함수가 만든 새 타이머).
      const timers = (await env.db.select().from(outboxMessages)).filter((row) => row.messageType === "ESCALATION_TIMER" && (row.envelope as QueueMessage).incidentId === incident.id);
      expect(timers.map((row) => (row.envelope as Extract<QueueMessage, { type: "ESCALATION_TIMER" }>).payload)).toEqual([expect.objectContaining({ step: 2, phase: "READ" })]);
      expect(alerts).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", subjectId: incident.id, messageType: "ESCALATION_TIMER", reason: "TIMER_RERUN", discriminator: timer.messageId })]);
      expect(deleted).toHaveLength(1);
      expect(reports).toEqual([]);
    });

    it("같은 타이머가 두 번째로 DLQ에 오면 다시 실행하지 않고, 운영 알림은 처음 처리 때의 1번뿐이다", async () => {
      const { incident } = await incidentIn("NOTIFYING_1ST");
      const timer = currentTimer(incident);
      const counted = countingRegistry(stepRegistry());
      const first = makeDeps({ registry: counted.registry });
      expect(await processDlqMessage(first.deps, received(timer))).toEqual({ kind: "HANDLED", reason: "TIMER_RERUN" });
      const again = makeDeps({ registry: counted.registry });
      expect(await processDlqMessage(again.deps, received(timer))).toEqual({ kind: "DUPLICATE" });
      expect(counted.calls).toEqual(["READ"]);
      expect(again.sent).toEqual([]);
      expect([...first.alerts, ...again.alerts]).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", reason: "TIMER_RERUN" })]);
      expect(again.deleted).toHaveLength(1);
    });

    it("처리 함수가 실패하면 다시 실행하지 않고 운영에 한 번 알리며, 사건은 그대로 두어 주기 점검에 맡긴다", async () => {
      const { incident } = await incidentIn("NOTIFYING_1ST");
      const timer = currentTimer(incident);
      let runs = 0;
      const broken: EscalationPhaseRegistry = {
        READ: async () => {
          runs += 1;
          throw new Error("handler broke");
        },
      };
      const first = makeDeps({ registry: broken });
      expect(await processDlqMessage(first.deps, received(timer))).toEqual({ kind: "HANDLED", reason: "TIMER_RETRY_FAILED" });
      expect(first.alerts).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", reason: "TIMER_RETRY_FAILED", discriminator: `${timer.messageId}:RETRY` })]);
      expect(first.deleted).toHaveLength(1);
      expect(first.sent).toEqual([]);
      const [after] = await env.db.select().from(incidents).where(eq(incidents.id, incident.id));
      expect(after).toMatchObject({ status: "NOTIFYING_1ST", currentStep: 1, timerPhase: "READ", timerDueAt: incident.timerDueAt });

      // 다시 와도 실행하지 않고 다시 알리지 않습니다. 사건은 마감 시각 그대로라 주기 점검이 이어 갑니다.
      const again = makeDeps({ registry: broken });
      expect(await processDlqMessage(again.deps, received(timer))).toEqual({ kind: "DUPLICATE" });
      expect(runs).toBe(1);
      expect(again.alerts).toEqual([]);
    });

    it("DLQ 처리기에 처리기가 없는 다음 동작(재확인 등)의 타이머는 실행하지 않고 운영에 한 번 알린 뒤 주기 점검에 맡긴다", async () => {
      const { incident } = await incidentIn("NOTIFYING_2ND");
      const [recheck] = await env.db
        .update(incidents)
        .set({ timerPhase: "RECHECK", timerDueAt: new Date(Date.now() + 30_000), recheckRequestId: randomUUID() })
        .where(eq(incidents.id, incident.id))
        .returning();
      const timer = currentTimer(recheck!);
      const { deps, alerts, sent, reports } = makeDeps({ registry: stepRegistry() });
      expect(await processDlqMessage(deps, received(timer))).toEqual({ kind: "HANDLED", reason: "TIMER_RETRY_FAILED" });
      expect(sent).toEqual([]);
      expect(reports).toEqual([]);
      expect(alerts).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", reason: "TIMER_RETRY_FAILED" })]);
      const [after] = await env.db.select().from(incidents).where(eq(incidents.id, incident.id));
      expect(after).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK", timerDueAt: recheck!.timerDueAt });
    });

    it("지난 타이머(그 사이 다음 단계로 넘어감)는 실행하지 않고 ALREADY_ADVANCED로 지운다", async () => {
      const { incident } = await incidentIn("NOTIFYING_1ST");
      const timer = currentTimer(incident);
      await env.db.update(incidents).set({ status: "NOTIFYING_2ND", currentStep: 2, timerDueAt: new Date(Date.now() + 120_000) }).where(eq(incidents.id, incident.id));
      const counted = countingRegistry(stepRegistry());
      const { deps, alerts } = makeDeps({ registry: counted.registry });
      expect(await processDlqMessage(deps, received(timer))).toEqual({ kind: "HANDLED", reason: "ALREADY_ADVANCED" });
      expect(counted.calls).toEqual([]);
      expect(alerts).toEqual([expect.objectContaining({ reason: "ALREADY_ADVANCED", messageType: "ESCALATION_TIMER" })]);
    });

    it("DLQ 처리기 2대가 같은 타이머를 함께 받아도 처리 함수는 사건을 한 번만 넘기고 운영 알림도 한 번이다", async () => {
      const { incident } = await incidentIn("NOTIFYING_1ST");
      const timer = currentTimer(incident);
      const a = makeDeps({ registry: stepRegistry() });
      const b = makeDeps({ registry: stepRegistry() });
      const outcomes = await Promise.all([processDlqMessage(a.deps, received(timer)), processDlqMessage(b.deps, received(timer))]);
      expect(outcomes.map((o) => (o.kind === "HANDLED" ? o.reason : o.kind)).sort()).toEqual(["DUPLICATE", "TIMER_RERUN"]);
      expect(a.alerts.length + b.alerts.length).toBe(1);
      const changes = await env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incident.id), eq(incidentEvents.kind, "STEP_CHANGED")));
      expect(changes).toHaveLength(1);
      const pushes = (await env.db.select().from(outboxMessages)).filter((row) => row.messageType === "PUSH_SEND" && (row.envelope as QueueMessage).incidentId === incident.id);
      expect(pushes.length).toBeLessThanOrEqual(1);
    });
  });

  it("모르는 메시지는 알리고 지운다", async () => {
    const { deps, alerts, deleted } = makeDeps();
    expect(await processDlqMessage(deps, received("not json"))).toEqual({ kind: "HANDLED", reason: "UNKNOWN_MESSAGE" });
    expect(alerts[0]).toMatchObject({ kind: "DLQ_MESSAGE_HANDLED", reason: "UNKNOWN_MESSAGE", subjectId: null });
    expect(deleted).toHaveLength(1);
  });

  describe('"[위험 지속] 확인 필요" 동시 알림', () => {
    async function notEligibleGroup(otherStatus: "QUEUED" | "SENT") {
      const { incident, user } = await incidentIn("NOTIFYING_2ND");
      // 재확인이 "위험 지속인데 자동 신고 조건 미달"로 끝나 이 알림을 보낸 사건은 다음 동작이 비어 있습니다(부록 B 314번의 적용 범위, #589).
      await env.db.update(incidents).set({ timerPhase: null, timerDueAt: null }).where(eq(incidents.id, incident.id));
      const { user: other } = await createUser(env.db);
      const mine = await notificationFor(incident.id, user.id, 2);
      const theirs = await notificationFor(incident.id, other.id, 2, otherStatus);
      await env.db.insert(incidentEvents).values({
        incidentId: incident.id,
        kind: "RECHECK",
        occurredAt: new Date(),
        detail: { isAutoCallEligible: false, [NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY]: [mine.id, theirs.id] },
      });
      return { incident, mine, theirs };
    }

    it("다른 대상자가 받았으면 119로 넘기지 않는다", async () => {
      const { incident, mine } = await notEligibleGroup("SENT");
      const { deps, reports } = makeDeps();
      expect(await processDlqMessage(deps, received(pushMessage({ incidentId: incident.id, notificationId: mine.id, step: 2 })))).toEqual({
        kind: "HANDLED",
        reason: "OTHER_RECIPIENT_RECEIVED",
      });
      expect(reports).toEqual([]);
      expect(await notificationRow(mine.id)).toMatchObject({ status: "FAILED", dlqResult: "ALREADY_ADVANCED" });
    });

    it("다른 대상자가 아직 발송 중이면 이 알림만 FAILED로 두고, 마지막으로 실패한 메시지가 119로 넘긴다", async () => {
      const { incident, mine, theirs } = await notEligibleGroup("QUEUED");
      const first = makeDeps();
      expect(await processDlqMessage(first.deps, received(pushMessage({ incidentId: incident.id, notificationId: mine.id, step: 2 })))).toEqual({
        kind: "HANDLED",
        reason: "WAITING_OTHER_RECIPIENTS",
      });
      expect(first.reports).toEqual([]);
      expect((await notificationRow(mine.id)).status).toBe("FAILED");

      const last = makeDeps();
      expect(await processDlqMessage(last.deps, received(pushMessage({ incidentId: incident.id, notificationId: theirs.id, step: 2 })))).toEqual({
        kind: "HANDLED",
        reason: "ESCALATED_119",
      });
      expect(last.reports).toEqual([{ incidentId: incident.id, trigger: "PUSH_FAILED" }]);
    });
  });

  describe("실제 119 접수 공통 함수(모의 웹훅)와 게이트를 붙였을 때", () => {
    // 주소는 API가 암호화하고 워커·DLQ 처리기는 복호화만 합니다. 같은 키로 두 쪽을 만듭니다.
    const key = randomBytes(32);
    const cipher = createFieldCipher({ kind: "local", service: "worker", key });
    const apiCipher = createFieldCipher({ kind: "local", service: "api", key });
    // 모의 119 메시지에는 주소가 들어가므로 그 로그는 따로 모읍니다(이 시험의 개인정보 검사 대상이 아님).
    const callLogger = createLogger({ service: "test", write: () => undefined });

    // 시스템 전체 상한(`alert.system_call_max_count`)에 앞 시험의 접수가 섞이지 않게 비웁니다.
    beforeEach(async () => {
      await env.db.delete(emergencyCalls);
    });

    /** 1·2차 담당자가 배정된 사건. 주소는 실제 접수 함수가 복호화할 수 있게 암호화해 둡니다. */
    async function chainWorld(status: "NOTIFYING_1ST" | "NOTIFYING_2ND" | "RESOLVED", options: { mismatch?: boolean; callsToday?: number; assignees?: 0 | 1 | 2 } = {}) {
      const { agency, user: first } = await createUser(env.db);
      const { user: second } = await createUser(env.db);
      const recipient = await createRecipient(env.db, agency.id);
      await env.db.update(recipients).set({ addressDetailEnc: await apiCipher.encrypt("address", "시험 주소") }).where(eq(recipients.id, recipient.id));
      // `assignees` 1이면 1차 담당자만, 0이면 아무도 배정하지 않습니다(보류 알림 대상자가 1명, 0명. 부록 B 310번).
      if (options.assignees !== 0) {
        await env.db.insert(recipientAssignments).values([
          { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
          ...(options.assignees === 1 ? [] : [{ recipientId: recipient.id, userId: second.id, alertPriority: 2 }]),
        ]);
      }
      const incident = await createIncident(env.db, recipient.id, status);
      const step = status === "NOTIFYING_1ST" ? 1 : 2;
      const [row] = await env.db
        .update(incidents)
        .set({
          currentStep: step,
          stepEnteredAt: new Date(),
          timerPhase: status === "RESOLVED" ? null : "READ",
          timerDueAt: status === "RESOLVED" ? null : new Date(Date.now() + 60_000),
          ...(status === "RESOLVED" ? { closedAt: new Date() } : {}),
          ...(options.mismatch ? { verification: "MISMATCH" as const } : {}),
        })
        .where(eq(incidents.id, incident.id))
        .returning();
      // 같은 대상자의 오늘 자동 신고(하루 상한 시험용)
      for (let i = 0; i < (options.callsToday ?? 0); i += 1) {
        const past = await createIncident(env.db, recipient.id, "RESOLVED");
        await env.db.insert(emergencyCalls).values({ incidentId: past.id, trigger: "NO_RESPONSE", payloadEnc: "enc" });
      }
      return { incident: row!, first, second };
    }

    function realDeps() {
      const made = makeDeps();
      const sendOpsAlert = made.deps.sendOpsAlert;
      const emergency = createEmergencyCall({
        policy: emergencyCallPolicyFromConfig(config),
        transport: new FakeMock119Transport(callLogger),
        cipher,
        audit: createAuditLog({ store: createAuditStore(env.db) }),
        auditTimeoutMs: config.audit.fallback_save_timeout_sec * 1000,
        sendOpsAlert,
        logger: callLogger,
        adminWebBaseUrl: "https://admin.example.test",
        gate: createCallCapGate({ alert: config.alert, logger: callLogger, sendOpsAlert }),
        clock: { nowMs: () => 0, sleep: async () => undefined },
      });
      made.deps.report119 = (outbox, request, hooks) => emergency.report(outbox, { ...request, ...hooks });
      return made;
    }

    const callsOf = (incidentId: string) => env.db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId));
    const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;

    it("2차 담당자 발송 실패는 재확인 없이 119(모의) 접수 기록을 사유 PUSH_FAILED로 남기고 사건을 ESCALATED_119로 바꾼다", async () => {
      const { incident, second } = await chainWorld("NOTIFYING_2ND");
      const n = await notificationFor(incident.id, second.id, 2);
      const { deps, alerts } = realDeps();
      expect(await processDlqMessage(deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 })))).toEqual({
        kind: "HANDLED",
        reason: "ESCALATED_119",
      });
      const calls = await callsOf(incident.id);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.trigger).toBe("PUSH_FAILED");
      expect((await incidentOf(incident.id)).status).toBe("ESCALATED_119");
      expect(await notificationRow(n.id)).toMatchObject({ status: "FAILED", dlqResult: "ADVANCED" });
      expect(alerts.filter((a) => a.kind === "EMERGENCY_CALL_BY_SEND_FAILURE")).toHaveLength(1);
    });

    it("이미 조치되어 닫힌 사건의 2차 발송 실패는 119로 넘기지 않고 사건 상태를 바꾸지 않는다", async () => {
      const { incident, second } = await chainWorld("RESOLVED");
      const n = await notificationFor(incident.id, second.id, 2);
      const { deps } = realDeps();
      expect(await processDlqMessage(deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 })))).toEqual({
        kind: "HANDLED",
        reason: "ALREADY_ADVANCED",
      });
      expect(await callsOf(incident.id)).toHaveLength(0);
      expect((await incidentOf(incident.id)).status).toBe("RESOLVED");
      expect((await notificationRow(n.id)).dlqResult).toBe("ALREADY_ADVANCED");
    });

    it("점수 불일치(MISMATCH) 사건의 2차 발송 실패는 119로 바로 넘기지 않고 119 보류로 간다", async () => {
      const { incident, second } = await chainWorld("NOTIFYING_2ND", { mismatch: true });
      const n = await notificationFor(incident.id, second.id, 2);
      const { deps, alerts } = realDeps();
      expect(await processDlqMessage(deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 })))).toEqual({
        kind: "HANDLED",
        reason: "CALL_HELD",
      });
      expect(await callsOf(incident.id)).toHaveLength(0);
      expect(alerts.some((a) => a.kind === "EMERGENCY_CALL_BY_SEND_FAILURE")).toBe(false);
      expect(alerts).toContainEqual(expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", reason: "CALL_HELD" }));
      const after = await incidentOf(incident.id);
      expect(after).toMatchObject({ status: "NOTIFYING_2ND", callHoldReason: "MISMATCH", timerPhase: "CALL_HOLD" });
    });

    /** 2차 발송 실패로 119 보류에 들어간 사건과, 그때 1·2차 담당자에게 간 보류 알림의 발송 메시지 */
    async function heldWorld(options: { mismatch?: boolean; callsToday?: number; assignees?: 0 | 1 | 2 }) {
      const { incident, first, second } = await chainWorld("NOTIFYING_2ND", options);
      const n = await notificationFor(incident.id, second.id, 2);
      const entered = realDeps();
      expect(await processDlqMessage(entered.deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      const holdPushes = (await env.db.select().from(outboxMessages))
        .map((row) => row.envelope as QueueMessage)
        .filter((m): m is Extract<QueueMessage, { type: "PUSH_SEND" }> => m.type === "PUSH_SEND" && m.incidentId === incident.id);
      expect(holdPushes).toHaveLength(options.assignees ?? 2);
      return { held: await incidentOf(incident.id), holdPushes, first, second, secondStepNotification: n };
    }

    const holdEventsOf = (incidentId: string) => env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "CALL_HOLD")));
    /** 이 사건의 `CALL_HOLD` 타이머 메시지(아웃박스)와 지연 */
    const holdTimersOf = async (incidentId: string) =>
      (await env.db.select().from(outboxMessages))
        .filter((row) => row.messageType === "ESCALATION_TIMER")
        .map((row) => ({ message: row.envelope as Extract<QueueMessage, { type: "ESCALATION_TIMER" }>, delaySec: row.delaySec }))
        .filter((t) => t.message.incidentId === incidentId && t.message.payload.phase === "CALL_HOLD");
    const unreachedWaitMs = config.alert.call_hold_unreached_wait_sec * 1000;
    /** 마감이 "지금 + 60초" 근처인가(DB 시각과 시험 시각의 차이를 몇 초 둠) */
    const expectAdvancedDue = (due: Date | null, startedAtMs: number) => {
      expect(due).not.toBeNull();
      expect(due!.getTime()).toBeGreaterThanOrEqual(startedAtMs + unreachedWaitMs - 5_000);
      expect(due!.getTime()).toBeLessThanOrEqual(Date.now() + unreachedWaitMs + 5_000);
    };
    /**
     * DB 시각(알림 행의 `created_at`과 같은 시계). 앞서 만든 행보다 밀리초 단위로 뒤가 되게 잠깐 기다린 뒤 잽니다.
     * 판정은 두 시각을 JS `Date`(밀리초)로 견주므로, 같은 밀리초면 "보류 끝 전에 만든 알림"이 아닙니다. 실제 보류는 분 단위라 겹치지 않습니다.
     */
    const dbClock = async () => {
      await env.tmp.pool.query("SELECT pg_sleep(0.002)");
      return new Date((await env.tmp.pool.query<{ now: Date }>("SELECT clock_timestamp() AS now")).rows[0]!.now);
    };
    /**
     * 보류가 끝나 재확인이 시작된 모양으로 사건을 바꿉니다(`CALL_HOLD` 처리기가 한 것과 같은 다음 동작).
     * 처리기처럼 보류 끝의 재확인을 시작한 이력(`STEP_CHANGED`, `CALL_HOLD` → `RECHECK`)도 남깁니다(#566, 부록 B 309번이 이 시각으로 가림).
     */
    async function endHold(incidentId: string, after: { timerPhase: "RECHECK" | null }) {
      // 처리기는 알림 생성 시각과 보류 끝 시각을 ms 단위(JS Date)로 비교합니다. 직전에 만든 알림과 같은 ms가 되면
      // "보류 끝 뒤에 만든 알림"으로 읽히므로, DB 시계가 넘어간 뒤에 보류를 끝냅니다(#796).
      await env.tmp.pool.query("SELECT pg_sleep(0.005)");
      await env.db.insert(incidentEvents).values({
        incidentId,
        kind: "STEP_CHANGED",
        occurredAt: await dbClock(),
        detail: { reason: CALL_HOLD_END_REASON, step: 2, fromPhase: "CALL_HOLD", toPhase: "RECHECK" },
      });
      const [row] = await env.db
        .update(incidents)
        .set(after.timerPhase === "RECHECK" ? { timerPhase: "RECHECK", timerDueAt: new Date(Date.now() + 30_000), recheckRequestId: randomUUID(), recheckResult: null } : { timerPhase: null, timerDueAt: null, recheckResult: "DANGER_PERSISTS" })
        .where(eq(incidents.id, incidentId))
        .returning();
      return row!;
    }

    it("119 보류에 들어갈 때 만든 보류 알림의 행 ID가 사건 이력 CALL_HOLD의 detail에 남는다 (부록 B 305번)", async () => {
      const { held, holdPushes } = await heldWorld({ mismatch: true });
      const events = await holdEventsOf(held.id);
      expect(events).toHaveLength(1);
      const ids = (events[0]!.detail as Record<string, unknown>)[CALL_HOLD_ALERT_NOTIFICATIONS_KEY];
      expect(Array.isArray(ids) ? [...ids].sort() : ids).toEqual(holdPushes.map((p) => p.payload.notificationId).sort());
      expect(events[0]!.detail).toMatchObject({ reason: "MISMATCH", reasons: ["MISMATCH"] });
    });

    it.each([
      { name: "다음 동작이 RECHECK, 보류 끝의 재확인 중", timerPhase: "RECHECK" as const },
      { name: "다음 동작이 비어 있음, 자동 신고 조건을 못 채워 사람을 기다림", timerPhase: null },
    ])("보류가 끝난 사건($name)에서 보류 알림의 발송 실패를 처리해도 119 접수가 없고 사건 상태와 다음 동작이 그대로다 (부록 B 305번)", async ({ timerPhase }) => {
      const { held, holdPushes } = await heldWorld({ mismatch: true });
      const after = await endHold(held.id, { timerPhase });
      for (const push of holdPushes) {
        const { deps, alerts, reports, deleted } = realDeps();
        const tracked: EmergencyCallRequest[] = [];
        const report = deps.report119!;
        deps.report119 = async (outbox, request) => {
          tracked.push(request);
          return report(outbox, request);
        };
        expect(await processDlqMessage(deps, received(push))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
        expect(tracked).toEqual([]);
        expect(reports).toEqual([]);
        expect(alerts).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", subjectId: held.id, stage: 2, reason: "CALL_HELD" })]);
        expect(deleted).toHaveLength(1);
        expect(await notificationRow(push.payload.notificationId)).toMatchObject({ status: "FAILED", dlqResult: "ALREADY_ADVANCED" });
      }
      expect(await callsOf(held.id)).toHaveLength(0);
      const now = await incidentOf(held.id);
      expect(now).toMatchObject({ status: after.status, timerPhase: after.timerPhase, timerDueAt: after.timerDueAt, recheckRequestId: after.recheckRequestId, recheckResult: after.recheckResult });
    });

    it("보류가 끝난 뒤에 만든 일반 2차 알림의 발송 실패는 지금처럼 바로 119로 간다(보류 알림은 알림 행 ID로, 보류 끝 전후는 만든 시각으로 가림. 부록 B 305·309번)", async () => {
      const { held, second } = await heldWorld({ mismatch: true });
      await endHold(held.id, { timerPhase: "RECHECK" });
      const normal = await notificationFor(held.id, second.id, 2);
      const { deps } = realDeps();
      expect(await processDlqMessage(deps, received(pushMessage({ incidentId: held.id, notificationId: normal.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: "ESCALATED_119" });
      expect(await callsOf(held.id)).toHaveLength(1);
      expect((await incidentOf(held.id)).status).toBe("ESCALATED_119");
    });

    it.each([
      { name: "보류 끝의 재확인 중(RECHECK)", timerPhase: "RECHECK" as const, madeAt: "보류 중" },
      { name: "보류 끝의 재확인이 이미 판정함(다음 동작 없음)", timerPhase: null, madeAt: "보류 중" },
      { name: "보류 끝의 재확인 중(RECHECK)", timerPhase: "RECHECK" as const, madeAt: "보류 전" },
    ])(
      "보류를 거친 사건에서 $madeAt 만든 일반 2차 알림의 발송 실패를 보류가 끝난 뒤($name) 처리하면 119 접수 없이 재확인에 맡긴다 (부록 B 309번)",
      async ({ timerPhase, madeAt }) => {
        // 보류 전에 만든 알림: 보류에 들어간 실패와 같은 때 보낸 다른 일반 2차 알림(재시도 중이던 것)입니다.
        const { incident, second } = await chainWorld("NOTIFYING_2ND", { mismatch: true });
        const before = madeAt === "보류 전" ? await notificationFor(incident.id, second.id, 2) : null;
        const n = await notificationFor(incident.id, second.id, 2);
        const entered = realDeps();
        expect(await processDlqMessage(entered.deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
        const held = await incidentOf(incident.id);
        expect(held.timerPhase).toBe("CALL_HOLD");
        const late = before ?? (await notificationFor(incident.id, second.id, 2));
        const after = await endHold(held.id, { timerPhase });

        const { deps, alerts, reports, deleted } = realDeps();
        expect(await processDlqMessage(deps, received(pushMessage({ incidentId: held.id, notificationId: late.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
        expect(reports).toEqual([]);
        expect(await callsOf(held.id)).toHaveLength(0);
        // 운영 알림은 보냅니다. 사건은 그대로 두고 보류 끝의 재확인(진행 중이면 그 결과, 판정이 났으면 그 처리)이 이어 갑니다([제안]).
        expect(alerts).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", subjectId: held.id, stage: 2, reason: "CALL_HELD" })]);
        expect(deleted).toHaveLength(1);
        expect(await notificationRow(late.id)).toMatchObject({ status: "FAILED", dlqResult: "ALREADY_ADVANCED" });
        expect(await incidentOf(held.id)).toMatchObject({ status: after.status, timerPhase: after.timerPhase, timerDueAt: after.timerDueAt, recheckRequestId: after.recheckRequestId, recheckResult: after.recheckResult });
      },
    );

    it("보류 끝 전에 만든 일반 2차 알림의 발송 실패를 DLQ 처리기 2대가 함께 받아도 119 접수 없이 한 번만 처리하고 한 번만 알린다 (부록 B 309번)", async () => {
      const { held, second } = await heldWorld({ mismatch: true });
      const late = await notificationFor(held.id, second.id, 2);
      await endHold(held.id, { timerPhase: "RECHECK" });
      const message = pushMessage({ incidentId: held.id, notificationId: late.id, step: 2 });
      const a = realDeps();
      const b = realDeps();
      const outcomes = await Promise.all([processDlqMessage(a.deps, received(message)), processDlqMessage(b.deps, received(message))]);
      expect(outcomes.map((o) => (o.kind === "HANDLED" ? o.reason : o.kind)).sort()).toEqual(["CALL_HELD", "DUPLICATE"]);
      expect(a.alerts.length + b.alerts.length).toBe(1);
      expect(await callsOf(held.id)).toHaveLength(0);
      expect(await incidentOf(held.id)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK" });
    });

    it("#546 배포 전에 들어간 보류(이력에 알림 행 ID가 없음)가 끝난 뒤 처리된 step 2 담당자 발송 실패는 보류 알림으로 보고 119로 넘기지 않는다 [제안]", async () => {
      const { held, holdPushes } = await heldWorld({ mismatch: true });
      // 배포 전 이력의 모양: 알림 행 ID 키가 없습니다.
      const [event] = await holdEventsOf(held.id);
      const legacy = { ...(event!.detail as Record<string, unknown>) };
      delete legacy[CALL_HOLD_ALERT_NOTIFICATIONS_KEY];
      await env.db.update(incidentEvents).set({ detail: legacy }).where(eq(incidentEvents.id, event!.id));
      await endHold(held.id, { timerPhase: "RECHECK" });
      const { deps } = realDeps();
      expect(await processDlqMessage(deps, received(holdPushes[0]!))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      expect(await callsOf(held.id)).toHaveLength(0);
      expect(await incidentOf(held.id)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK" });
    });

    it.each([
      { name: "점수 불일치(MISMATCH), 대상자 2명", options: { mismatch: true }, holdReason: "MISMATCH" },
      { name: "하루 상한(DAILY_CAP), 대상자 2명", options: { callsToday: config.alert.emergency_call_max_per_day }, holdReason: "DAILY_CAP" },
      { name: "점수 불일치(MISMATCH), 대상자 1명", options: { mismatch: true, assignees: 1 as const }, holdReason: "MISMATCH" },
    ])(
      "$name: 보류 중 보류 알림이 담당자 전원에게 발송 실패하면 119로 넘기지 않고 재확인 마감을 call_hold_unreached_wait_sec 뒤로 앞당긴다 (부록 B 306번)",
      async ({ options, holdReason }) => {
        // 바뀐 시험: 전에는 보류 5분 마감을 그대로 두었습니다(부록 B 300번). 306번으로 전원 실패면 60초 뒤 재확인입니다.
        const { held, holdPushes } = await heldWorld(options);
        expect(held).toMatchObject({ status: "NOTIFYING_2ND", callHoldReason: holdReason, timerPhase: "CALL_HOLD" });
        const startedAtMs = Date.now();

        for (const [index, push] of holdPushes.entries()) {
          const { deps, alerts, deleted, reports } = realDeps();
          expect(await processDlqMessage(deps, received(push))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
          expect(await notificationRow(push.payload.notificationId)).toMatchObject({ status: "FAILED", dlqResult: "ALREADY_ADVANCED" });
          // 처리 결과와 운영 알림은 보류 중일 때와 같습니다.
          expect(alerts).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", subjectId: held.id, stage: 2, reason: "CALL_HELD" })]);
          expect(deleted).toHaveLength(1);
          expect(reports).toEqual([]);
          if (index < holdPushes.length - 1) {
            // 다른 대상자는 아직 재시도 중: 마감은 그대로입니다.
            expect((await incidentOf(held.id)).timerDueAt).toEqual(held.timerDueAt);
          }
        }

        expect(await callsOf(held.id)).toHaveLength(0);
        const after = await incidentOf(held.id);
        expect(after).toMatchObject({ status: "NOTIFYING_2ND", callHoldReason: holdReason, timerPhase: "CALL_HOLD" });
        expectAdvancedDue(after.timerDueAt, startedAtMs);
        expect(after.timerDueAt!.getTime()).toBeLessThan(held.timerDueAt!.getTime());
        // 앞당긴 마감의 `CALL_HOLD` 타이머가 1건 더 들어갑니다(원래 5분 타이머는 마감이 달라 지난 타이머로 버려짐).
        const holdTimers = await holdTimersOf(held.id);
        expect(holdTimers).toHaveLength(2);
        const advanced = holdTimers.find((t) => new Date(t.message.payload.dueAt).getTime() === after.timerDueAt!.getTime());
        expect(advanced).toMatchObject({ delaySec: config.alert.call_hold_unreached_wait_sec, message: { payload: { step: 2, phase: "CALL_HOLD" } } });
      },
    );

    it("1·2차 담당자가 0명인 사건은 보류에 들어갈 때부터 마감을 call_hold_unreached_wait_sec 뒤로 두고, 이력과 운영 알림에 CALL_HOLD_UNREACHED를 남긴다 (부록 B 310번)", async () => {
      const startedAtMs = Date.now();
      const { held } = await heldWorld({ mismatch: true, assignees: 0 });
      expect(held).toMatchObject({ status: "NOTIFYING_2ND", callHoldReason: "MISMATCH", timerPhase: "CALL_HOLD" });
      expectAdvancedDue(held.timerDueAt, startedAtMs);
      // 타이머는 처음부터 60초짜리 1건입니다(5분 타이머를 넣지 않음).
      const holdTimers = await holdTimersOf(held.id);
      expect(holdTimers).toHaveLength(1);
      expect(holdTimers[0]).toMatchObject({ delaySec: config.alert.call_hold_unreached_wait_sec });
      expect(new Date(holdTimers[0]!.message.payload.dueAt).getTime()).toBe(held.timerDueAt!.getTime());
      const [hold] = await holdEventsOf(held.id);
      expect(hold!.detail).toMatchObject({ reason: "MISMATCH", [CALL_HOLD_ALERT_NOTIFICATIONS_KEY]: [] });
      const unreached = (await env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, held.id), eq(incidentEvents.kind, "STEP_CHANGED")))).filter(
        (e) => (e.detail as Record<string, unknown>).reason === "CALL_HOLD_UNREACHED",
      );
      expect(unreached).toHaveLength(1);
      expect(unreached[0]!.detail).toMatchObject({ step: 2, fromPhase: "CALL_HOLD", toPhase: "CALL_HOLD", waitSec: config.alert.call_hold_unreached_wait_sec, failedNotificationCount: 0 });
      expect(await callsOf(held.id)).toHaveLength(0);
    });

    it("담당자 0명 보류의 운영 알림은 CALL_HOLD_ENTERED 한 건이고 사유가 CALL_HOLD_UNREACHED다 (부록 B 310번)", async () => {
      const { incident, second } = await chainWorld("NOTIFYING_2ND", { mismatch: true, assignees: 0 });
      const n = await notificationFor(incident.id, second.id, 2);
      const { deps, alerts } = realDeps();
      expect(await processDlqMessage(deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      expect(alerts.filter((a) => a.kind === "CALL_HOLD_ENTERED")).toEqual([expect.objectContaining({ subjectId: incident.id, stage: 2, reason: "CALL_HOLD_UNREACHED" })]);
    });

    it("담당자 0명 보류 중에 다른 step 2 발송 실패가 와도 마감을 다시 바꾸지 않고, 늦추지도 않는다 (부록 B 306·310번)", async () => {
      const { incident, second } = await chainWorld("NOTIFYING_2ND", { mismatch: true, assignees: 0 });
      const other = await notificationFor(incident.id, second.id, 2);
      const n = await notificationFor(incident.id, second.id, 2);
      const entered = realDeps();
      expect(await processDlqMessage(entered.deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      const held = await incidentOf(incident.id);
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      const { deps } = realDeps();
      expect(await processDlqMessage(deps, received(pushMessage({ incidentId: held.id, notificationId: other.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      expect(await incidentOf(held.id)).toMatchObject({ timerPhase: "CALL_HOLD", timerDueAt: held.timerDueAt });
      expect(await holdTimersOf(held.id)).toHaveLength(1);
      const unreached = (await env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, held.id), eq(incidentEvents.kind, "STEP_CHANGED")))).filter(
        (e) => (e.detail as Record<string, unknown>).reason === "CALL_HOLD_UNREACHED",
      );
      expect(unreached).toHaveLength(1);
      expect(await callsOf(held.id)).toHaveLength(0);
    });

    it("보류 알림 두 건의 실패를 DLQ 처리기 2대가 동시에 처리해도 마감은 한 번만 앞당겨지고 이력·타이머도 한 건씩이다 (부록 B 306번)", async () => {
      const { held, holdPushes } = await heldWorld({ mismatch: true });
      // 워커가 재시도를 다 쓰고 둘 다 `FAILED`로 남긴 뒤 DLQ로 보낸 모양입니다.
      await env.db.update(notifications).set({ status: "FAILED" }).where(eq(notifications.incidentId, held.id));
      const startedAtMs = Date.now();
      const a = realDeps();
      const b = realDeps();
      const outcomes = await Promise.all([processDlqMessage(a.deps, received(holdPushes[0]!)), processDlqMessage(b.deps, received(holdPushes[1]!))]);
      expect(outcomes).toEqual([
        { kind: "HANDLED", reason: "CALL_HELD" },
        { kind: "HANDLED", reason: "CALL_HELD" },
      ]);
      const after = await incidentOf(held.id);
      expectAdvancedDue(after.timerDueAt, startedAtMs);
      expect(await holdTimersOf(held.id)).toHaveLength(2);
      const unreached = (await env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, held.id), eq(incidentEvents.kind, "STEP_CHANGED")))).filter(
        (e) => (e.detail as Record<string, unknown>).reason === "CALL_HOLD_UNREACHED",
      );
      expect(unreached).toHaveLength(1);
      expect(await callsOf(held.id)).toHaveLength(0);
    });

    it("트랜잭션을 먼저 시작한 처리기가 잠금을 늦게 얻어도 보류 마감은 한 번만 앞당겨진다 (부록 B 306번, #725)", async () => {
      const { held, holdPushes } = await heldWorld({ mismatch: true });
      await env.db.update(notifications).set({ status: "FAILED" }).where(eq(notifications.incidentId, held.id));
      const startedAtMs = Date.now();
      const a = realDeps();
      const b = realDeps();
      // 처리기 B가 먼저 트랜잭션을 시작(트랜잭션 시각이 정해짐)한 뒤 멈추고, 그동안 A가 사건 행을 잠가 마감을 앞당기고 커밋합니다.
      // 그 뒤 B가 잠금을 얻습니다. B의 트랜잭션 시각은 A보다 이르므로, 잠근 뒤의 시각으로 재지 않으면 B가 마감을 한 번 더 앞당깁니다.
      let bStarted!: () => void;
      const bStartedP = new Promise<void>((resolve) => (bStarted = resolve));
      let releaseB!: () => void;
      const releaseBP = new Promise<void>((resolve) => (releaseB = resolve));
      const outboxB = b.deps.outbox;
      b.deps.outbox = {
        ...outboxB,
        transaction: (work) =>
          outboxB.transaction(async (ctx) => {
            await ctx.tx.execute(sql`SELECT now()`);
            bStarted();
            await releaseBP;
            return work(ctx);
          }),
      };
      const bDone = processDlqMessage(b.deps, received(holdPushes[1]!));
      await bStartedP;
      expect(await processDlqMessage(a.deps, received(holdPushes[0]!))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      const advanced = await incidentOf(held.id);
      expectAdvancedDue(advanced.timerDueAt, startedAtMs);
      releaseB();
      expect(await bDone).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      expect((await incidentOf(held.id)).timerDueAt).toEqual(advanced.timerDueAt);
      expect(await holdTimersOf(held.id)).toHaveLength(2);
      const unreached = (await env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, held.id), eq(incidentEvents.kind, "STEP_CHANGED")))).filter(
        (e) => (e.detail as Record<string, unknown>).reason === "CALL_HOLD_UNREACHED",
      );
      expect(unreached).toHaveLength(1);
      expect(await callsOf(held.id)).toHaveLength(0);
    });

    it("보류 중 한 사람이라도 보류 알림을 받았으면 다른 사람의 발송 실패로는 마감을 바꾸지 않는다(5분 그대로)", async () => {
      const { held, holdPushes } = await heldWorld({ mismatch: true });
      await env.db.update(notifications).set({ status: "SENT" }).where(eq(notifications.id, holdPushes[0]!.payload.notificationId));
      const { deps } = realDeps();
      expect(await processDlqMessage(deps, received(holdPushes[1]!))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      expect(await incidentOf(held.id)).toMatchObject({ timerPhase: "CALL_HOLD", timerDueAt: held.timerDueAt });
      expect(await holdTimersOf(held.id)).toHaveLength(1);
      expect(await callsOf(held.id)).toHaveLength(0);
    });

    it("원래 보류 마감이 60초 뒤보다 이르면 전원 실패여도 마감을 바꾸지 않는다", async () => {
      const { held, holdPushes } = await heldWorld({ mismatch: true });
      const early = new Date(Date.now() + 20_000);
      await env.db.update(incidents).set({ timerDueAt: early }).where(eq(incidents.id, held.id));
      for (const push of holdPushes) {
        const { deps } = realDeps();
        expect(await processDlqMessage(deps, received(push))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      }
      expect((await incidentOf(held.id)).timerDueAt).toEqual(early);
      expect(await holdTimersOf(held.id)).toHaveLength(1);
      expect(await callsOf(held.id)).toHaveLength(0);
    });

    it('보류 전에 보낸 "[위험 지속]" 알림이 보류 중에 대상자 전원 실패로 처리돼도 바로 119로 넘기지 않고 마감도 그대로다 (부록 B 306번)', async () => {
      // 바뀐 시험: 전에는 보류 중이어도 "[위험 지속]" 알림 전원 실패면 바로 119였습니다.
      const { incident, first } = await chainWorld("NOTIFYING_2ND", { mismatch: true });
      const alertRow = await notificationFor(incident.id, first.id, 2);
      await env.db.insert(incidentEvents).values({ incidentId: incident.id, kind: "RECHECK", occurredAt: new Date(Date.now() - 60_000), detail: { isAutoCallEligible: false, [NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY]: [alertRow.id] } });
      const { held } = await (async () => {
        const n = await notificationFor(incident.id, first.id, 2);
        const entered = realDeps();
        expect(await processDlqMessage(entered.deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
        return { held: await incidentOf(incident.id) };
      })();
      expect(held.timerPhase).toBe("CALL_HOLD");
      const { deps, reports } = realDeps();
      expect(await processDlqMessage(deps, received(pushMessage({ incidentId: held.id, notificationId: alertRow.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      expect(reports).toEqual([]);
      expect(await callsOf(held.id)).toHaveLength(0);
      expect(await incidentOf(held.id)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "CALL_HOLD", timerDueAt: held.timerDueAt });
    });

    it('보류 중 보낸 보류 알림과 "[위험 지속]" 알림을 합쳐 모두 실패해야 앞당기고, 뒤늦게 온 실패 메시지는 앞당긴 마감을 다시 바꾸지 않는다', async () => {
      const { held, holdPushes, first, second } = await heldWorld({ mismatch: true });
      // 보류에 들어간 뒤 보낸 "[위험 지속]" 알림(시험용으로 직접 만듦)
      const later = [await notificationFor(held.id, first.id, 2), await notificationFor(held.id, second.id, 2)];
      await env.db.insert(incidentEvents).values({ incidentId: held.id, kind: "RECHECK", occurredAt: new Date(Date.now() + 5_000), detail: { isAutoCallEligible: false, [NOT_ELIGIBLE_ALERT_NOTIFICATIONS_KEY]: later.map((n) => n.id) } });
      const startedAtMs = Date.now();

      // 보류 알림 둘이 먼저 실패: "[위험 지속]" 알림이 아직 발송 중이라 앞당기지 않습니다.
      for (const push of holdPushes) {
        const { deps } = realDeps();
        expect(await processDlqMessage(deps, received(push))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      }
      expect((await incidentOf(held.id)).timerDueAt).toEqual(held.timerDueAt);

      // "[위험 지속]" 알림 첫 번째 실패: 아직 하나가 남아 그대로입니다. 보류 중이라 119로도 넘기지 않습니다.
      const one = realDeps();
      expect(await processDlqMessage(one.deps, received(pushMessage({ incidentId: held.id, notificationId: later[0]!.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      expect((await incidentOf(held.id)).timerDueAt).toEqual(held.timerDueAt);

      // 마지막 실패: 전원 실패라 앞당깁니다.
      const last = realDeps();
      expect(await processDlqMessage(last.deps, received(pushMessage({ incidentId: held.id, notificationId: later[1]!.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      const advanced = await incidentOf(held.id);
      expectAdvancedDue(advanced.timerDueAt, startedAtMs);
      expect(await callsOf(held.id)).toHaveLength(0);

      // 뒤늦게 온 같은 알림의 다른 발송 메시지(메시지 ID가 달라 처리 키에 막히지 않음): 다시 전원 실패로 판정해도
      // "지금 + 60초"가 앞당긴 마감보다 늦으므로 마감과 타이머가 그대로입니다.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      const late = realDeps();
      expect(await processDlqMessage(late.deps, received(pushMessage({ incidentId: held.id, notificationId: later[1]!.id, step: 2 })))).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      expect((await incidentOf(held.id)).timerDueAt).toEqual(advanced.timerDueAt);
      expect(await holdTimersOf(held.id)).toHaveLength(2);
    });

    it("두 담당자의 step 2 발송 실패를 동시에 판단해 하나가 먼저 보류에 들어가면, 다른 하나도 119로 넘기지 않는다", async () => {
      const { incident, first, second } = await chainWorld("NOTIFYING_2ND", { mismatch: true });
      const { deps } = realDeps();
      const report = deps.report119!;
      // 둘 다 보류 전에 "119가 필요함"으로 판단한 뒤에야 접수 함수를 부르게 합니다.
      let waiting = 0;
      let release: () => void = () => undefined;
      const bothDecided = new Promise<void>((resolve) => {
        release = resolve;
      });
      deps.report119 = async (outbox, request) => {
        waiting += 1;
        if (waiting === 2) {
          release();
        }
        await bothDecided;
        return report(outbox, request);
      };
      const rows = [await notificationFor(incident.id, first.id, 2), await notificationFor(incident.id, second.id, 2)];
      const outcomes = await Promise.all(rows.map((row) => processDlqMessage(deps, received(pushMessage({ incidentId: incident.id, notificationId: row.id, step: 2 })))));
      expect(outcomes.map((o) => (o.kind === "HANDLED" ? o.reason : o.kind)).sort()).toEqual(["ALREADY_ADVANCED", "CALL_HELD"]);
      expect(await callsOf(incident.id)).toHaveLength(0);
      expect(await incidentOf(incident.id)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "CALL_HOLD" });
    });

    /** 기다렸다가 풀 수 있는 약속 */
    function latch() {
      let open: () => void = () => undefined;
      const promise = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { promise, open };
    }

    it.each([
      { name: "사건을 바꾼 쪽이 먼저 끝남", isChangerLast: false },
      { name: "사건을 바꾼 쪽이 늦게 끝나 바꾸지 못한 쪽(NO_CHANGE)이 먼저 끝남", isChangerLast: true },
    ])(
      "DLQ 처리기 2대가 같은 2차 발송 실패를 받아 둘 다 119 접수 함수를 불러도($name) 접수 1건, dlq_result ADVANCED, 운영 알림은 EMERGENCY_CALL_BY_SEND_FAILURE 1번이다 (#522)",
      async ({ isChangerLast }) => {
        const { incident, second } = await chainWorld("NOTIFYING_2ND");
        const n = await notificationFor(incident.id, second.id, 2);
        const message = pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 });
        const handlers = { a: realDeps(), b: realDeps() };
        // 둘 다 "119가 필요함"으로 판단해 커밋한 뒤에야 접수 함수를 부르게 하고, 부르는 순서와 끝나는 순서를 정합니다.
        const callOrder: ("a" | "b")[] = [];
        const bothCalled = latch();
        const firstReported = latch();
        const finished = { a: latch(), b: latch() };
        for (const name of ["a", "b"] as const) {
          const real = handlers[name].deps.report119!;
          handlers[name].deps.report119 = async (outbox, request, hooks) => {
            callOrder.push(name);
            if (callOrder.length === 2) {
              bothCalled.open();
            }
            await bothCalled.promise;
            const isFirst = callOrder[0] === name;
            if (!isFirst) {
              await firstReported.promise;
            }
            const result = await real(outbox, request, hooks);
            if (isFirst) {
              firstReported.open();
              if (isChangerLast) {
                // 바꾼 쪽은 바꾸지 못한 쪽이 처리를 다 끝낸 뒤에야 돌아옵니다.
                await finished[callOrder[1]!].promise;
              }
            }
            return result;
          };
        }
        const outcomes = await Promise.all(
          (["a", "b"] as const).map((name) => processDlqMessage(handlers[name].deps, received(message)).finally(() => finished[name].open())),
        );
        expect(outcomes.map((o) => (o.kind === "HANDLED" ? o.reason : o.kind)).sort()).toEqual(["DUPLICATE", "ESCALATED_119"]);
        expect(await callsOf(incident.id)).toHaveLength(1);
        expect((await incidentOf(incident.id)).status).toBe("ESCALATED_119");
        expect(await notificationRow(n.id)).toMatchObject({ status: "FAILED", dlqResult: "ADVANCED" });
        expect([...handlers.a.alerts, ...handlers.b.alerts].filter((a) => a.kind === "EMERGENCY_CALL_BY_SEND_FAILURE" || a.kind === "DLQ_MESSAGE_HANDLED")).toEqual([
          expect.objectContaining({ kind: "EMERGENCY_CALL_BY_SEND_FAILURE", subjectId: incident.id, stage: 2, reason: "ESCALATED_119" }),
        ]);
        expect(handlers.a.deleted.length + handlers.b.deleted.length).toBe(2);
        // 같은 메시지가 DLQ에 다시 보여도 처리 키가 있어 알리지 않고 지웁니다.
        const late = realDeps();
        expect(await processDlqMessage(late.deps, received(message))).toEqual({ kind: "DUPLICATE" });
        expect(late.alerts).toEqual([]);
      },
    );

    it("접수 함수가 사건을 바꾸는 트랜잭션이 결과·키를 남긴 뒤 커밋하지 못하면 119 전환으로 처리하지 않고 DLQ에 남긴다(지우지 않음). 다시 받으면 처리한다 (#522 검토)", async () => {
      const { incident, second } = await chainWorld("NOTIFYING_2ND");
      const n = await notificationFor(incident.id, second.id, 2);
      const message = pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 });
      const broken = realDeps();
      const real = broken.deps.report119!;
      // 결과·키를 남긴 다음 같은 트랜잭션에서 오류가 나 커밋되지 않는 경우(DB 장애로 커밋 실패와 같은 결과)
      broken.deps.report119 = (outbox, request, hooks) =>
        real(outbox, request, {
          onChanged: async (tx) => {
            await hooks!.onChanged!(tx);
            throw new Error("commit failed");
          },
        });
      expect(await processDlqMessage(broken.deps, received(message))).toEqual({ kind: "KEPT" });
      expect(broken.deleted).toEqual([]);
      expect(broken.alerts).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", reason: "PROCESSING_FAILED" })]);
      expect(await callsOf(incident.id)).toHaveLength(0);
      expect((await incidentOf(incident.id)).status).toBe("NOTIFYING_2ND");
      expect((await notificationRow(n.id)).dlqResult).toBeNull();
      const keys = await env.db.select().from(processedMessages).where(eq(processedMessages.idempotencyKey, dlqProcessedKey(message.messageId)));
      expect(keys).toEqual([]);

      // DLQ 가시성 뒤 다시 받으면 처리합니다.
      const ok = realDeps();
      expect(await processDlqMessage(ok.deps, received(message))).toEqual({ kind: "HANDLED", reason: "ESCALATED_119" });
      expect(await callsOf(incident.id)).toHaveLength(1);
      expect(ok.alerts.filter((a) => a.kind === "EMERGENCY_CALL_BY_SEND_FAILURE")).toHaveLength(1);
    });

    it("NOTIFYING_2ND 사건에 단계 없는 담당자 발송(회복 통보·119 전환 알림·출동 확인)과 모르는 type 메시지가 DLQ에 와도 119 접수가 없고 사건 상태·다음 동작이 그대로다 (#106 완료 조건 3)", async () => {
      const { incident, second } = await chainWorld("NOTIFYING_2ND");
      const notice = await notificationFor(incident.id, second.id, null);
      const noStep = realDeps();
      expect(await processDlqMessage(noStep.deps, received(pushMessage({ incidentId: incident.id, notificationId: notice.id, step: null, target: "ASSIGNEE" })))).toEqual({
        kind: "HANDLED",
        reason: "NO_CHAIN_EFFECT",
      });
      expect(noStep.alerts).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", reason: "NO_CHAIN_EFFECT", stage: null })]);
      expect((await notificationRow(notice.id)).status).toBe("FAILED");

      // 봉투는 맞지만 type이 모르는 문자열인 메시지
      const known = pushMessage({ incidentId: incident.id, notificationId: notice.id, step: 2 });
      const unknown = realDeps();
      expect(await processDlqMessage(unknown.deps, received(JSON.stringify({ ...known, type: "SOMETHING_NEW" })))).toEqual({ kind: "HANDLED", reason: "UNKNOWN_MESSAGE" });
      expect(unknown.alerts).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", reason: "UNKNOWN_MESSAGE", subjectId: null })]);
      expect(unknown.deleted).toHaveLength(1);

      expect(await callsOf(incident.id)).toHaveLength(0);
      expect(await incidentOf(incident.id)).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: incident.timerPhase, timerDueAt: incident.timerDueAt });
    });

    describe("DLQ 처리기 2대와 타이머가 시간차로 겹칠 때 (#522)", () => {
      function timerOf(row: typeof incidents.$inferSelect) {
        return createEnvelope({
          type: "ESCALATION_TIMER",
          idempotencyKey: idempotencyKey.escalationTimer(row.id, row.currentStep as Step, row.timerPhase!),
          traceId: row.traceId,
          incidentId: row.id,
          payload: { step: row.currentStep as Step, phase: row.timerPhase!, seq: 0, dueAt: row.timerDueAt!.toISOString() },
        });
      }
      const orders = [
        { name: "발송 실패 먼저", order: "PUSH_FIRST" as const },
        { name: "타이머 먼저", order: "TIMER_FIRST" as const },
        { name: "동시에", order: "TOGETHER" as const },
      ];

      it.each(orders)("1차 발송 실패와 1차 확인 타이머가 각각 다른 DLQ 처리기에 와도($name) 2차 전이는 한 번이고 2차 알림·타이머도 한 건씩이다", async ({ order }) => {
        const { incident, first } = await chainWorld("NOTIFYING_1ST");
        const n = await notificationFor(incident.id, first.id, 1);
        const push = () => processDlqMessage(realDeps().deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 1 })));
        const timer = () => processDlqMessage(makeDeps({ registry: stepRegistry() }).deps, received(timerOf(incident)));
        const outcomes =
          order === "TOGETHER" ? await Promise.all([push(), timer()]) : order === "PUSH_FIRST" ? [await push(), await timer()] : [await timer(), await push()];
        expect(outcomes.every((o) => o.kind === "HANDLED")).toBe(true);
        const changes = await env.db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incident.id), eq(incidentEvents.kind, "STEP_CHANGED")));
        expect(changes).toHaveLength(1);
        const rows = (await env.db.select().from(outboxMessages)).filter((row) => (row.envelope as QueueMessage).incidentId === incident.id);
        expect(rows.filter((row) => row.messageType === "PUSH_SEND")).toHaveLength(1);
        expect(rows.filter((row) => row.messageType === "ESCALATION_TIMER")).toHaveLength(1);
        expect(await incidentOf(incident.id)).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "READ" });
        expect(await callsOf(incident.id)).toHaveLength(0);
      });

      it.each(orders)("2차 발송 실패(DLQ 처리기 2대)와 2차 확인 타이머가 겹쳐도($name) 119 접수는 1건이고 운영 알림 EMERGENCY_CALL_BY_SEND_FAILURE도 1번이다", async ({ order }) => {
        const { incident, second } = await chainWorld("NOTIFYING_2ND");
        const n = await notificationFor(incident.id, second.id, 2);
        const message = pushMessage({ incidentId: incident.id, notificationId: n.id, step: 2 });
        const pushers = [realDeps(), realDeps()];
        const timerDeps = makeDeps({ registry: stepRegistry() });
        const pushes = () => Promise.all(pushers.map((p) => processDlqMessage(p.deps, received(message))));
        const timer = () => processDlqMessage(timerDeps.deps, received(timerOf(incident)));
        if (order === "TOGETHER") {
          await Promise.all([pushes(), timer()]);
        } else if (order === "PUSH_FIRST") {
          await pushes();
          await timer();
        } else {
          await timer();
          await pushes();
        }
        expect(await callsOf(incident.id)).toHaveLength(1);
        expect((await callsOf(incident.id))[0]!.trigger).toBe("PUSH_FAILED");
        expect((await incidentOf(incident.id)).status).toBe("ESCALATED_119");
        expect(await notificationRow(n.id)).toMatchObject({ dlqResult: "ADVANCED" });
        expect(pushers.flatMap((p) => p.alerts).filter((a) => a.kind === "EMERGENCY_CALL_BY_SEND_FAILURE")).toHaveLength(1);
        expect(pushers.flatMap((p) => p.alerts).filter((a) => a.kind === "DLQ_MESSAGE_HANDLED")).toEqual([]);
        // 타이머는 재확인을 시작했거나(타이머 먼저) 지난 타이머로 버려졌습니다. 어느 쪽이든 긴급 큐에 다시 넣지 않습니다.
        expect(timerDeps.sent).toEqual([]);
        expect(timerDeps.alerts).toHaveLength(1);
      });
    });

    it("1차 발송 실패로 2차로 넘기면 긴급 큐로 갈 2차 PUSH_SEND(step 2, ASSIGNEE)와 READ 타이머가 1건씩 생긴다", async () => {
      const { incident, first, second } = await chainWorld("NOTIFYING_1ST");
      const n = await notificationFor(incident.id, first.id, 1);
      const { deps } = realDeps();
      expect(await processDlqMessage(deps, received(pushMessage({ incidentId: incident.id, notificationId: n.id, step: 1 })))).toEqual({
        kind: "HANDLED",
        reason: "ADVANCED_TO_SECOND",
      });
      const rows = (await env.db.select().from(outboxMessages)).filter((row) => (row.envelope as QueueMessage).incidentId === incident.id);
      const pushes = rows.filter((row) => row.messageType === "PUSH_SEND").map((row) => row.envelope as Extract<QueueMessage, { type: "PUSH_SEND" }>);
      const timers = rows.filter((row) => row.messageType === "ESCALATION_TIMER").map((row) => row.envelope as Extract<QueueMessage, { type: "ESCALATION_TIMER" }>);
      expect(pushes).toHaveLength(1);
      expect(pushes[0]!.payload).toMatchObject({ step: 2, target: "ASSIGNEE" });
      const [secondNotification] = await env.db.select().from(notifications).where(eq(notifications.id, pushes[0]!.payload.notificationId));
      expect(secondNotification!.userId).toBe(second.id);
      expect(timers).toHaveLength(1);
      expect(timers[0]!.payload).toMatchObject({ step: 2, phase: "READ" });
      expect(rows.every((row) => row.queue === "EMERGENCY")).toBe(true);
    });
  });

  it("영상 방 닫기·링크 만료·사건 닫힘 메시지는 119 없이 사건을 그대로 두고 지운다", async () => {
    const { incident } = await incidentIn("NOTIFYING_2ND");
    const liveRoomId = randomUUID();
    const expiresAt = new Date().toISOString();
    const messages: QueueMessage[] = [
      createEnvelope({ type: "LIVE_ROOM_CLOSE", idempotencyKey: idempotencyKey.liveRoomClose(liveRoomId, expiresAt), traceId: "trace-dlq-1", incidentId: incident.id, payload: { liveRoomId, expectedExpiresAt: expiresAt } }),
      createEnvelope({ type: "LINK_EXPIRE", idempotencyKey: idempotencyKey.linkExpire(liveRoomId, expiresAt), traceId: "trace-dlq-2", incidentId: incident.id, payload: { liveRoomId, expectedExpiresAt: expiresAt } }),
      createEnvelope({ type: "INCIDENT_CLOSED", idempotencyKey: idempotencyKey.incidentClosed(incident.id), traceId: "trace-dlq-3", incidentId: incident.id, payload: { incidentId: incident.id } }),
    ];
    for (const message of messages) {
      const { deps, reports, deleted, alerts } = makeDeps();
      expect(await processDlqMessage(deps, received(message))).toEqual({ kind: "HANDLED", reason: "NO_CHAIN_EFFECT" });
      expect(reports).toEqual([]);
      expect(deleted).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ kind: "DLQ_MESSAGE_HANDLED", messageType: message.type, stage: null });
    }
    const [after] = await env.db.select().from(incidents).where(eq(incidents.id, incident.id));
    expect(after!.status).toBe("NOTIFYING_2ND");
  });

  it("로그와 알림에 사람 이름·본문을 남기지 않는다", () => {
    const joined = lines.join("\n");
    expect(joined).not.toContain("테스트 대상자");
    expect(joined).not.toContain("테스트 담당자");
    expect(joined).not.toContain("본문");
  });
});

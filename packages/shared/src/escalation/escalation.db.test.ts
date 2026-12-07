import { randomUUID } from "node:crypto";
import type { QueueMessage } from "@ai-care/contracts";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { renderIncidentNotification } from "../incident/notification-templates.js";
import { createLogger } from "../logger.js";
import { createFakeDispatcher, type FakeDispatcher } from "../notification/fake-dispatcher.js";
import { createPushSendHandler } from "../notification/push-send-handler.js";
import { createPgDedupe } from "../ops-alert/dedupe.js";
import { createOpsAlerter } from "../ops-alert/send.js";
import { FakeOpsAlertTransport } from "../ops-alert/transport.js";
import { createChainStepGuard } from "../queue/chain-guard.js";
import { createHandlerRegistry, type ConsumerLoopDeps } from "../queue/consumer-loop.js";
import { processQueueMessage, type MessageHandler } from "../queue/consumer.js";
import { createOutbox } from "../queue/outbox.js";
import type { ReceivedMessage } from "../queue/sqs.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createRecipient, createUser } from "../queue/test-fixtures.js";
import { alertUnhandledPhase, createEscalationPhaseRegistry, runEscalationPhase } from "./phase-registry.js";
import { notifyReassignedAssignees } from "./reassignment.js";
import { createTimerScheduleFailureHook, handleTimerScheduleFailure } from "./schedule-failure.js";
import { createStepTimeoutHandlers } from "./step-timeout.js";
import { createEscalationTimerGuard, createEscalationTimerHandler, type EscalationTimerCommit } from "./timer-handler.js";
import { enqueueEscalationTimer, readTimerDueAt, registerActionTimer, scheduleReadTimer } from "./timers.js";

// 이슈 #103 완료 조건과 개발 작업 가이드 5-4의 체인 시나리오 가운데 이 이슈의 것을 실제 PostgreSQL로 확인합니다.
// SQS는 가짜(보낸 요청을 기록)와 메모리 수신, 발송기는 가짜입니다. 시간을 실제로 기다리지 않고, 마감 시각·지연 값과 DB 상태로 확인합니다.
// 조치 API(#108)·열람 API(#126)는 아직 없어 조치는 조건부 업데이트를 직접 실행하고, 열람은 등록 함수를 직접 부릅니다.

const { incidentEvents, incidents, notifications, outboxMessages, processedMessages, recipientAssignments } = schema;
const RECIPIENT_NAME = "테스트 대상자";
const READ_SEC = config.alert.read_timeout_sec;
const ACTION_SEC = config.alert.action_timeout_sec;

describe.skipIf(!TEST_DB_URL)("확인·조치 타이머와 2차 전이 (#103)", () => {
  let env: QueueTestEnv;
  let lines: string[];
  let deleted: string[];
  let transport: FakeOpsAlertTransport;

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(() => {
    lines = [];
    deleted = [];
    env.fake.mode = "ok";
  });

  const logger = () => createLogger({ service: "test", write: (line) => lines.push(line) });
  const received = (message: QueueMessage): ReceivedMessage => ({
    sqsMessageId: randomUUID(),
    receiptHandle: `handle-${randomUUID()}`,
    body: JSON.stringify(message),
    receiveCount: 1,
  });
  const dbNowMs = async () => new Date((await env.tmp.pool.query<{ now: Date }>("SELECT now() AS now")).rows[0]!.now).getTime();

  /** 긴급 워커 한 대: `PUSH_SEND`(가짜 발송기) + `ESCALATION_TIMER`, 처리 전 확인 두 가지. `wrap`으로 타이머 처리기를 바꿔 끼웁니다. */
  function worker(
    dispatcher: FakeDispatcher,
    options: { wrap?: (real: MessageHandler<null, EscalationTimerCommit>) => MessageHandler<null, EscalationTimerCommit>; registryOverride?: Parameters<typeof createEscalationPhaseRegistry>[0] } = {},
  ) {
    transport ??= new FakeOpsAlertTransport(logger());
    const sendOpsAlert = createOpsAlerter({
      transport,
      dedupe: createPgDedupe(env.tmp.pool),
      logger: logger(),
      policy: { attempts: 1, delaysSec: [], timeoutSec: 1 },
    });
    const registry = options.registryOverride ?? createEscalationPhaseRegistry(createStepTimeoutHandlers({ alert: config.alert, logger: logger() }));
    const real = createEscalationTimerHandler({ db: env.db, outbox: env.outbox, registry, sendOpsAlert, logger: logger() });
    const chainGuard = createChainStepGuard(env.db);
    const timerGuard = createEscalationTimerGuard(env.db);
    const deps: ConsumerLoopDeps<unknown> = {
      db: env.db,
      sqs: { receive: async () => [], delete: async (_queue, handle) => void deleted.push(handle) },
      queue: "EMERGENCY",
      handler: createHandlerRegistry({
        PUSH_SEND: createPushSendHandler({ db: env.db, dispatcher, logger: logger(), dispatchTimeoutSec: 5 }),
        ESCALATION_TIMER: options.wrap ? options.wrap(real) : real,
      }),
      logger: logger(),
      shouldProcess: async (message) => (await chainGuard(message)) && (await timerGuard(message)),
    };
    return { deps, process: (message: QueueMessage) => processQueueMessage(deps, received(message)), sendOpsAlert, registry };
  }

  interface World {
    incidentId: string;
    recipientId: string;
    first: string;
    second: string;
    stepEnteredAt: Date;
    traceId: string;
  }

  /**
   * #100과 같은 일을 하는 사건 하나: 1차 진행 중(`NOTIFYING_1ST`, 1단계, 다음 동작 `READ`, 마감 = 단계에 들어간 시각 + 60초),
   * 1차 담당자 단계 알림과 1단계 확인 타이머를 한 트랜잭션으로 넣습니다. `enteredSecAgo`만큼 전에 단계에 들어간 것으로 둡니다.
   */
  async function world(options: { enteredSecAgo?: number } = {}): Promise<World> {
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    const traceId = `trace-${randomUUID()}`;
    const stepEnteredAt = new Date((await dbNowMs()) - (options.enteredSecAgo ?? 0) * 1000);
    const incidentId = await env.outbox.transaction(async (ctx) => {
      const [incident] = await ctx.tx
        .insert(incidents)
        .values({
          displayNo: `FALL-20261207-${randomUUID().slice(0, 8)}`,
          recipientId: recipient.id,
          type: "FALL",
          status: "NOTIFYING_1ST",
          escalationMode: "CHAIN",
          isTest: true,
          traceId,
          sourceEventId: randomUUID(),
          detectedAt: stepEnteredAt,
          receivedAt: stepEnteredAt,
          currentStep: 1,
          stepEnteredAt,
          timerPhase: "READ",
          timerDueAt: readTimerDueAt(stepEnteredAt, config.alert),
        })
        .returning();
      await requestIncidentNotification(ctx, {
        incidentId: incident!.id,
        userId: first.id,
        type: "INCIDENT_STEP",
        step: 1,
        target: "ASSIGNEE",
        ...renderIncidentNotification("STEP_FALL", { recipientName: RECIPIENT_NAME, cameraLabel: "안방", at: stepEnteredAt }),
        traceId,
      });
      await scheduleReadTimer(ctx, config.alert, { incidentId: incident!.id, traceId, step: 1, enteredAt: stepEnteredAt });
      return incident!.id;
    });
    return { incidentId, recipientId: recipient.id, first: first.id, second: second.id, stepEnteredAt, traceId };
  }

  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const notesOf = (incidentId: string) => env.db.select().from(notifications).where(eq(notifications.incidentId, incidentId)).orderBy(asc(notifications.createdAt));
  const outboxOf = async (incidentId: string, type?: string) =>
    (await env.db.select().from(outboxMessages).orderBy(asc(outboxMessages.createdAt))).filter(
      (row) => (row.envelope as QueueMessage).incidentId === incidentId && (type === undefined || row.messageType === type),
    );
  const timerMessages = async (incidentId: string) => (await outboxOf(incidentId, "ESCALATION_TIMER")).map((row) => row.envelope as QueueMessage);
  const timerOf = async (incidentId: string, step: 1 | 2, phase: string) =>
    (await timerMessages(incidentId)).find((m) => m.type === "ESCALATION_TIMER" && m.payload.step === step && m.payload.phase === phase)!;
  const pushOf = async (notificationId: string) =>
    (await env.db.select().from(outboxMessages)).find((row) => (row.envelope as { payload: { notificationId?: string } }).payload.notificationId === notificationId)!
      .envelope as QueueMessage;
  const secondStepNotes = async (incidentId: string) => (await notesOf(incidentId)).filter((n) => n.step === 2 && n.type === "INCIDENT_STEP");
  const eventsOf = (incidentId: string) => env.db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incidentId));
  /** 조치 API(#108)가 할 조건부 업데이트 흉내 */
  const act = (incidentId: string) =>
    env.tmp.pool.query("UPDATE incidents SET status = 'RESOLVED', closed_at = now() WHERE id = $1 AND status IN ('NOTIFYING_1ST', 'NOTIFYING_2ND')", [incidentId]);
  const firstStepNote = async (w: World) => (await notesOf(w.incidentId)).find((n) => n.userId === w.first && n.step === 1)!;

  describe("확인 타이머 (할 일 1, 완료 조건 1)", () => {
    it("1단계 확인 타이머는 단계에 들어간 시각 + 60초를 마감으로 SQS 지연 60초로 등록되고, 사건의 마감과 같다", async () => {
      const w = await world();
      const [timer] = await timerMessages(w.incidentId);
      expect(timer).toMatchObject({ type: "ESCALATION_TIMER", idempotencyKey: `ESCALATION_TIMER:${w.incidentId}:1:READ`, traceId: w.traceId });
      expect(timer!.payload).toEqual({ step: 1, phase: "READ", seq: 0, dueAt: new Date(w.stepEnteredAt.getTime() + READ_SEC * 1000).toISOString() });
      const [row] = await outboxOf(w.incidentId, "ESCALATION_TIMER");
      expect(row!.delaySec).toBe(READ_SEC);
      expect(row!.publishedAt).not.toBeNull();
      const sent = env.fake.calls.find((c) => c.action === "SendMessage" && String(c.input.MessageBody).includes(timer!.messageId));
      expect(sent?.input.DelaySeconds).toBe(READ_SEC);
      expect((await incidentOf(w.incidentId)).timerDueAt?.toISOString()).toBe((timer!.payload as { dueAt: string }).dueAt);
    });

    it("1차가 열람하지 않으면 타이머가 2차로 넘기고, 2차 알림·2차 확인 타이머·이력을 한 번에 저장한다. 1차 발송이 20초 늦어도 마감은 그대로다", async () => {
      const w = await world({ enteredSecAgo: READ_SEC });
      // 1차 발송이 단계에 들어간 지 20초 뒤에 성공
      const lateAccepted = new Date(w.stepEnteredAt.getTime() + 20_000);
      const dispatcher = createFakeDispatcher({ now: () => lateAccepted });
      const { process } = worker(dispatcher);
      const note = await firstStepNote(w);
      expect(await process(await pushOf(note.id))).toBe("PROCESSED");
      const before = await incidentOf(w.incidentId);
      expect(before.step1NotifiedAt?.getTime()).toBe(lateAccepted.getTime());
      expect(before.timerDueAt?.getTime()).toBe(w.stepEnteredAt.getTime() + READ_SEC * 1000);

      expect(await process(await timerOf(w.incidentId, 1, "READ"))).toBe("PROCESSED");
      const after = await incidentOf(w.incidentId);
      expect(after).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "READ" });
      expect(after.timerDueAt!.getTime() - after.stepEnteredAt!.getTime()).toBe(READ_SEC * 1000);
      const seconds = await secondStepNotes(w.incidentId);
      expect(seconds.map((n) => [n.userId, n.status, n.channel])).toEqual([[w.second, "QUEUED", "EMERGENCY"]]);
      expect(seconds[0]!.title).toBe(`[낙상 의심·2차] ${RECIPIENT_NAME} 님`);
      const step2Timer = await timerOf(w.incidentId, 2, "READ");
      expect(step2Timer.payload).toMatchObject({ step: 2, phase: "READ", dueAt: after.timerDueAt!.toISOString() });
      expect((await outboxOf(w.incidentId, "ESCALATION_TIMER")).map((r) => r.delaySec)).toEqual([READ_SEC, READ_SEC]);
      expect(await eventsOf(w.incidentId)).toMatchObject([{ kind: "STEP_CHANGED", detail: { reason: "READ_TIMEOUT", fromStep: 1, toStep: 2 } }]);
      // 커밋 직후 2차 알림과 타이머를 바로 발행했다
      expect((await outboxOf(w.incidentId)).every((r) => r.publishedAt !== null)).toBe(true);
      // 2차 알림이 나간다
      expect(await process(await pushOf(seconds[0]!.id))).toBe("PROCESSED");
      expect(dispatcher.accepted.map((r) => [r.userId, r.step])).toEqual([
        [w.first, 1],
        [w.second, 2],
      ]);
      // 메시지·로그에 이름이 없다
      expect(JSON.stringify(await outboxOf(w.incidentId))).not.toContain(RECIPIENT_NAME);
      expect(lines.join("\n")).not.toContain(RECIPIENT_NAME);
    });

    it("2단계 확인 타이머가 만료되면 상태는 NOTIFYING_2ND 그대로 다음 동작을 RECHECK로 두고 마감과 재확인 타이머를 저장한다(판정은 #105)", async () => {
      const w = await world({ enteredSecAgo: READ_SEC });
      const { process } = worker(createFakeDispatcher());
      await process(await timerOf(w.incidentId, 1, "READ"));
      const notesBefore = (await notesOf(w.incidentId)).length;
      expect(await process(await timerOf(w.incidentId, 2, "READ"))).toBe("PROCESSED");
      const after = await incidentOf(w.incidentId);
      expect(after).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "RECHECK" });
      const now = await dbNowMs();
      expect(after.timerDueAt!.getTime()).toBeGreaterThan(now + (config.alert.recheck_sec - 5) * 1000);
      expect(after.timerDueAt!.getTime()).toBeLessThanOrEqual(now + config.alert.recheck_sec * 1000);
      expect((await notesOf(w.incidentId)).length).toBe(notesBefore);
      // 재확인 타이머 메시지는 #105가 처리기와 함께 넣습니다(요청 번호도 같은 트랜잭션).
      expect((await timerMessages(w.incidentId)).map((m) => (m.payload as { phase: string }).phase)).toEqual(["READ", "READ", "RECHECK"]);
      expect(after.recheckRequestId).not.toBeNull();
      const events = await eventsOf(w.incidentId);
      expect(events.map((e) => e.detail)).toContainEqual({ reason: "READ_TIMEOUT", step: 2, fromPhase: "READ", toPhase: "RECHECK" });
    });
  });

  describe("조치 타이머 (할 일 2, 6, 완료 조건 2)", () => {
    it("1차가 50초에 열람하면 마감이 열람 + 60초(약 110초)로 바뀌고, 확인 타이머는 버려지며 조치 타이머가 2차로 넘긴다", async () => {
      const w = await world({ enteredSecAgo: 50 });
      const note = await firstStepNote(w);
      const result = await env.outbox.transaction((ctx) => registerActionTimer(ctx, config.alert, { notificationId: note.id }));
      expect(result).toMatchObject({ kind: "REGISTERED", step: 1 });
      const incident = await incidentOf(w.incidentId);
      expect(incident).toMatchObject({ status: "NOTIFYING_1ST", timerPhase: "ACTION" });
      const fromEntered = incident.timerDueAt!.getTime() - w.stepEnteredAt.getTime();
      expect(fromEntered).toBeGreaterThanOrEqual((50 + ACTION_SEC) * 1000);
      expect(fromEntered).toBeLessThan((50 + ACTION_SEC + 3) * 1000);
      const action = await timerOf(w.incidentId, 1, "ACTION");
      expect(action.idempotencyKey).toBe(`ESCALATION_TIMER:${w.incidentId}:1:ACTION`);
      expect((await outboxOf(w.incidentId, "ESCALATION_TIMER")).map((r) => r.delaySec)).toEqual([READ_SEC, ACTION_SEC]);

      const { process } = worker(createFakeDispatcher());
      // 60초의 확인 타이머: 지난 타이머라 키를 남기지 않고 지운다
      const read = await timerOf(w.incidentId, 1, "READ");
      expect(await process(read)).toBe("SKIPPED");
      expect(await env.db.select().from(processedMessages).where(eq(processedMessages.idempotencyKey, read.idempotencyKey))).toHaveLength(0);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_1ST", timerPhase: "ACTION" });
      expect(await secondStepNotes(w.incidentId)).toHaveLength(0);
      // 110초의 조치 타이머
      expect(await process(action)).toBe("PROCESSED");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "READ" });
      expect((await secondStepNotes(w.incidentId)).map((n) => n.userId)).toEqual([w.second]);
      expect(await eventsOf(w.incidentId)).toMatchObject([{ kind: "STEP_CHANGED", detail: { reason: "ACTION_TIMEOUT" } }]);
    });

    it("두 번째 열람, 다른 사람의 열람, 지난 단계의 열람은 타이머를 바꾸지 않는다", async () => {
      const w = await world();
      const note = await firstStepNote(w);
      expect(await env.outbox.transaction((ctx) => registerActionTimer(ctx, config.alert, { notificationId: note.id }))).toMatchObject({ kind: "REGISTERED" });
      const dueAfterFirst = (await incidentOf(w.incidentId)).timerDueAt;
      expect(await env.outbox.transaction((ctx) => registerActionTimer(ctx, config.alert, { notificationId: note.id }))).toEqual({
        kind: "IGNORED",
        reason: "ALREADY_REGISTERED",
      });
      expect((await incidentOf(w.incidentId)).timerDueAt).toEqual(dueAfterFirst);

      // 다른 사람: 배정되지 않은 사람에게 간 1단계 알림, 보호자 알림
      const other = await world();
      const { user: stranger } = await createUser(env.db);
      const { strangerNote, guardianNote } = await env.outbox.transaction(async (ctx) => {
        const text = renderIncidentNotification("STEP_FALL", { recipientName: RECIPIENT_NAME, cameraLabel: "안방", at: new Date() });
        const base = { incidentId: other.incidentId, traceId: other.traceId, ...text };
        const s = await requestIncidentNotification(ctx, { ...base, userId: stranger.id, type: "INCIDENT_STEP", step: 1, target: "ASSIGNEE" });
        const g = await requestIncidentNotification(ctx, { ...base, userId: stranger.id, type: "INCIDENT_GUARDIAN", step: null, target: "GUARDIAN" });
        return { strangerNote: s.notificationId, guardianNote: g.notificationId };
      });
      expect(await env.outbox.transaction((ctx) => registerActionTimer(ctx, config.alert, { notificationId: strangerNote }))).toEqual({
        kind: "IGNORED",
        reason: "NOT_CURRENT_ASSIGNEE",
      });
      expect(await env.outbox.transaction((ctx) => registerActionTimer(ctx, config.alert, { notificationId: guardianNote }))).toEqual({
        kind: "IGNORED",
        reason: "NOT_STEP_NOTIFICATION",
      });
      expect(await incidentOf(other.incidentId)).toMatchObject({ timerPhase: "READ" });

      // 이미 2차로 넘어간 뒤 1차의 열람은 기록만(타이머 없음)
      const moved = await world({ enteredSecAgo: READ_SEC });
      const { process } = worker(createFakeDispatcher());
      await process(await timerOf(moved.incidentId, 1, "READ"));
      const movedNote = await firstStepNote(moved);
      expect(await env.outbox.transaction((ctx) => registerActionTimer(ctx, config.alert, { notificationId: movedNote.id }))).toEqual({
        kind: "IGNORED",
        reason: "NOT_CURRENT_STEP",
      });
      expect(await incidentOf(moved.incidentId)).toMatchObject({ currentStep: 2, timerPhase: "READ" });
    });
  });

  describe("중복·재시작·동시 도착 (할 일 3·4, 완료 조건 3·4·5)", () => {
    it("같은 타이머 메시지가 두 번 와도(차례로, 동시에) 2차 알림은 1번만 간다", async () => {
      const w = await world({ enteredSecAgo: READ_SEC });
      const { process } = worker(createFakeDispatcher());
      const timer = await timerOf(w.incidentId, 1, "READ");
      expect(await process(timer)).toBe("PROCESSED");
      expect(await process(timer)).not.toBe("PROCESSED");
      expect(await secondStepNotes(w.incidentId)).toHaveLength(1);

      const v = await world({ enteredSecAgo: READ_SEC });
      const twice = await timerOf(v.incidentId, 1, "READ");
      const outcomes = await Promise.all([worker(createFakeDispatcher()).process(twice), worker(createFakeDispatcher()).process(twice)]);
      expect(outcomes.filter((o) => o === "PROCESSED")).toHaveLength(1);
      expect(await secondStepNotes(v.incidentId)).toHaveLength(1);
      expect(await timerMessages(v.incidentId)).toHaveLength(2);
      expect(await env.db.select().from(processedMessages).where(eq(processedMessages.idempotencyKey, twice.idempotencyKey))).toHaveLength(1);
    });

    it("처리 중 워커가 죽으면 아무것도 저장되지 않고 메시지가 남으며, 다시 뜬 워커가 이어서 2차로 한 번만 넘긴다", async () => {
      const w = await world({ enteredSecAgo: READ_SEC });
      const timer = await timerOf(w.incidentId, 1, "READ");
      const crashing = worker(createFakeDispatcher(), {
        wrap: (real) => ({
          ...real,
          async commit(tx, message, result) {
            await real.commit(tx, message, result);
            throw new Error("워커 중단 흉내");
          },
        }),
      });
      const outcome = await crashing.process(timer).catch(() => "FAILED");
      expect(outcome).toBe("FAILED");
      expect(deleted).toHaveLength(0);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_1ST", currentStep: 1 });
      expect(await secondStepNotes(w.incidentId)).toHaveLength(0);
      expect(await env.db.select().from(processedMessages).where(eq(processedMessages.idempotencyKey, timer.idempotencyKey))).toHaveLength(0);

      const restarted = worker(createFakeDispatcher());
      expect(await restarted.process(timer)).toBe("PROCESSED");
      expect(await secondStepNotes(w.incidentId)).toHaveLength(1);
    });

    it("SQS가 꺼진 동안 등록한 타이머는 아웃박스에 남아, 다시 뜬 프로그램의 재발송이 같은 지연으로 보낸다", async () => {
      env.fake.mode = "error";
      const w = await world();
      const [row] = await outboxOf(w.incidentId, "ESCALATION_TIMER");
      expect(row!.publishedAt).toBeNull();
      env.fake.mode = "ok";
      await env.tmp.pool.query("UPDATE outbox_messages SET created_at = created_at - interval '1 minute' WHERE published_at IS NULL");
      const restarted = env.another();
      try {
        await restarted.outbox.republishDue();
      } finally {
        await restarted.close();
      }
      const [after] = await outboxOf(w.incidentId, "ESCALATION_TIMER");
      expect(after!.publishedAt).not.toBeNull();
      const sent = env.fake.calls.filter((c) => c.action === "SendMessage" && String(c.input.MessageBody).includes(`ESCALATION_TIMER:${w.incidentId}:1:READ`));
      expect(sent.at(-1)?.input.DelaySeconds).toBe(READ_SEC);
    });

    it("조치 완료와 다음 단계 타이머가 동시에 도착하면 조치만 반영되고 2차 알림이 나가지 않는다(시험 시나리오 1)", async () => {
      // 조치가 먼저 커밋된 경우: 타이머는 버려지고 2차 알림이 만들어지지 않는다
      const a = await world({ enteredSecAgo: READ_SEC });
      await act(a.incidentId);
      const dispatcherA = createFakeDispatcher();
      expect(await worker(dispatcherA).process(await timerOf(a.incidentId, 1, "READ"))).toBe("PROCESSED");
      expect(await incidentOf(a.incidentId)).toMatchObject({ status: "RESOLVED", currentStep: 1 });
      expect(await secondStepNotes(a.incidentId)).toHaveLength(0);

      // 같은 순간에 도착: 어느 쪽이 먼저 잠그든 최종 상태는 조치, 2차 담당자에게 발송되지 않는다
      for (let i = 0; i < 5; i += 1) {
        const w = await world({ enteredSecAgo: READ_SEC });
        const dispatcher = createFakeDispatcher();
        const { process } = worker(dispatcher);
        const [timerOutcome] = await Promise.all([process(await timerOf(w.incidentId, 1, "READ")), act(w.incidentId)]);
        expect(timerOutcome).toBe("PROCESSED");
        expect((await incidentOf(w.incidentId)).status).toBe("RESOLVED");
        for (const note of await secondStepNotes(w.incidentId)) {
          // 2차 알림이 먼저 만들어졌어도 보내기 전 확인이 끝난 사건이라 버린다
          expect(await process(await pushOf(note.id))).toBe("SKIPPED");
        }
        expect(dispatcher.requests.filter((r) => r.step === 2)).toHaveLength(0);
      }
    });
  });

  describe("단계별 처리기 등록표 (할 일 7, 완료 조건 7)", () => {
    it("같은 단계를 두 번 등록하면 기동할 때 던진다", () => {
      const handlers = createStepTimeoutHandlers({ alert: config.alert, logger: logger() });
      expect(() => createEscalationPhaseRegistry(handlers, { READ: handlers.READ })).toThrow(/READ/);
    });

    it("처리기가 없는 단계 값의 사건은 바뀌지 않고, 타이머가 여러 번 와도 주기 점검에서 다시 봐도 운영 알림은 1번 간다", async () => {
      const w = await world();
      const dueAt = new Date((await dbNowMs()) - 1000);
      await env.db.update(incidents).set({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "CALL_RETRY", timerDueAt: dueAt }).where(eq(incidents.id, w.incidentId));
      const before = await incidentOf(w.incidentId);
      await env.outbox.transaction((ctx) =>
        enqueueEscalationTimer(ctx, { incidentId: w.incidentId, traceId: w.traceId, step: 2, phase: "CALL_RETRY", dueAt, delaySec: 0 }),
      );
      const message = await timerOf(w.incidentId, 2, "CALL_RETRY");
      transport = new FakeOpsAlertTransport(logger());
      const { process, sendOpsAlert, registry } = worker(createFakeDispatcher());
      expect(await process(message)).toBe("FAILED");
      expect(await process(message)).toBe("FAILED");
      // 지우지 않고 키도 남기지 않아 DLQ로 간다
      expect(deleted).toHaveLength(0);
      expect(await env.db.select().from(processedMessages).where(eq(processedMessages.idempotencyKey, message.idempotencyKey))).toHaveLength(0);

      // 주기 점검(#107)이 같은 함수로 부르는 경로
      const swept = await env.outbox.transaction((ctx) => runEscalationPhase(ctx, registry, { incidentId: w.incidentId }));
      expect(swept).toMatchObject({ kind: "UNHANDLED", phase: "CALL_RETRY", step: 2 });
      if (swept.kind === "UNHANDLED") {
        expect(await alertUnhandledPhase(sendOpsAlert, { incidentId: w.incidentId, phase: swept.phase, step: swept.step, traceId: swept.traceId })).toEqual({ status: "DUPLICATE" });
      }

      const after = await incidentOf(w.incidentId);
      expect(after).toEqual(before);
      expect(transport.sent).toHaveLength(1);
      expect(transport.sent[0]).toContain("UNKNOWN_NEXT_ACTION");
      expect(transport.sent[0]).toContain(w.incidentId);
      expect(transport.sent[0]).toContain("NO_HANDLER_CALL_RETRY");
      expect(transport.sent[0]).not.toContain(RECIPIENT_NAME);
    });

    it("주기 점검 경로는 마감이 지나지 않은 사건을 처리하지 않는다", async () => {
      const w = await world();
      const { registry } = worker(createFakeDispatcher());
      expect(await env.outbox.transaction((ctx) => runEscalationPhase(ctx, registry, { incidentId: w.incidentId }))).toEqual({ kind: "DISCARDED", reason: "NOT_DUE" });
      await env.db.update(incidents).set({ timerDueAt: new Date((await dbNowMs()) - 1000) }).where(eq(incidents.id, w.incidentId));
      expect(await env.outbox.transaction((ctx) => runEscalationPhase(ctx, registry, { incidentId: w.incidentId }))).toMatchObject({ kind: "ADVANCED", phase: "READ" });
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND" });
    });
  });

  describe("타이머 예약 실패 (할 일 5)", () => {
    /** 다른 시험이 남긴 못 보낸 행이 끼지 않게 모두 보냄으로 표시합니다. */
    const settleOthers = () => env.db.update(outboxMessages).set({ publishedAt: sql`now()` }).where(isNull(outboxMessages.publishedAt));
    const ageRows = () => env.tmp.pool.query("UPDATE outbox_messages SET created_at = created_at - interval '1 minute' WHERE published_at IS NULL");

    it("1단계 확인 타이머를 send_retry_count번 연속 큐에 넣지 못하면 발행기가 넘김 함수를 불러 2차로 넘긴다(한 번만)", async () => {
      await settleOthers();
      const hooked = createOutbox({
        db: env.db,
        sqs: env.gateway,
        config: config.outbox,
        logger: logger(),
        onPublishExhausted: createTimerScheduleFailureHook({ config, logger: logger() }),
      });
      env.fake.mode = "error";
      const w = await world();
      // 사건을 만든 트랜잭션의 커밋 직후 발행이 1번째 실패
      const [timerRow] = await outboxOf(w.incidentId, "ESCALATION_TIMER");
      expect(timerRow!.publishAttempts).toBe(1);
      for (let attempt = 2; attempt < config.alert.send_retry_count; attempt += 1) {
        await ageRows();
        await hooked.republishDue();
        expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_1ST" });
      }
      await ageRows();
      await hooked.republishDue();
      const [counted] = await outboxOf(w.incidentId, "ESCALATION_TIMER");
      expect(counted!.publishAttempts).toBeGreaterThanOrEqual(config.alert.send_retry_count);
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "READ" });
      expect(await secondStepNotes(w.incidentId)).toHaveLength(1);
      expect(await eventsOf(w.incidentId)).toMatchObject([{ kind: "STEP_CHANGED", detail: { reason: "TIMER_SCHEDULE_FAILED" } }]);
      // 넘긴 뒤 더 실패해도 다시 넘기지 않는다
      await ageRows();
      await hooked.republishDue();
      expect(await secondStepNotes(w.incidentId)).toHaveLength(1);
      env.fake.mode = "ok";
      await settleOthers();
    });

    it("2단계 예약 실패는 119 전환 함수(#104)를 부르고, 아직 없으면 사건을 그대로 두며, 지난 타이머면 아무것도 하지 않는다", async () => {
      const w = await world({ enteredSecAgo: READ_SEC });
      await worker(createFakeDispatcher()).process(await timerOf(w.incidentId, 1, "READ"));
      const step2 = await timerOf(w.incidentId, 2, "READ");
      const calls: string[] = [];
      const deps = {
        config,
        logger: logger(),
        escalateTo119: async (_outbox: unknown, incident: { id: string }) => {
          calls.push(incident.id);
          return { kind: "NO_CHANGE" as const, reason: "TEST" };
        },
      };
      // 119 전환 함수가 없으면 사건을 그대로 두고, 있으면 사건을 확인한 트랜잭션 밖에서 그 함수를 부른다
      expect(await env.outbox.transaction((ctx) => handleTimerScheduleFailure(ctx, { config, logger: logger() }, step2))).toBe("NO_119_HANDLER");
      expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "READ" });
      expect(await env.outbox.transaction((ctx) => handleTimerScheduleFailure(ctx, deps, step2))).toBe("NEEDS_119");
      expect(calls).toEqual([]);
      await createTimerScheduleFailureHook(deps).handle(step2, env.outbox);
      expect(calls).toEqual([w.incidentId]);
      // 지난 1단계 타이머의 예약 실패는 무시
      const staleTimer = await timerOf(w.incidentId, 1, "READ");
      expect(await env.outbox.transaction((ctx) => handleTimerScheduleFailure(ctx, deps, staleTimer))).toBe("IGNORED");
    });
  });

  describe("배정 변경 (할 일 8, 완료 조건 6)", () => {
    const reassign = async (w: World, step: 1 | 2) => {
      const { user } = await createUser(env.db);
      await env.db.delete(recipientAssignments).where(and(eq(recipientAssignments.recipientId, w.recipientId), eq(recipientAssignments.alertPriority, step)));
      await env.db.insert(recipientAssignments).values({ recipientId: w.recipientId, userId: user.id, alertPriority: step });
      const { notificationIds } = await env.outbox.transaction((ctx) =>
        notifyReassignedAssignees(ctx, { recipientId: w.recipientId, change: { newAssignees: { [step]: user.id } }, logger: logger() }),
      );
      return { userId: user.id, notificationIds };
    };

    it("진행 중인 사건의 1차를 바꾸면 새 1차에게 바로 단계 알림이 가고, 이전 1차 앞으로 남은 알림은 버리며, 타이머는 다시 잡지 않는다", async () => {
      const w = await world();
      const timerBefore = (await incidentOf(w.incidentId)).timerDueAt;
      const oldNote = await firstStepNote(w);
      const { userId: newFirst, notificationIds } = await reassign(w, 1);
      expect(notificationIds).toHaveLength(1);
      const [note] = await env.db.select().from(notifications).where(eq(notifications.id, notificationIds[0]!));
      expect(note).toMatchObject({ userId: newFirst, type: "INCIDENT_STEP", step: 1, channel: "EMERGENCY" });
      expect(note!.title).toBe(`[낙상 의심] ${RECIPIENT_NAME} 님`);
      expect((await incidentOf(w.incidentId)).timerDueAt).toEqual(timerBefore);
      expect(await timerMessages(w.incidentId)).toHaveLength(1);

      const dispatcher = createFakeDispatcher();
      const { process } = worker(dispatcher);
      expect(await process(await pushOf(oldNote.id))).toBe("SKIPPED");
      expect(await process(await pushOf(note!.id))).toBe("PROCESSED");
      expect(dispatcher.accepted.map((r) => r.userId)).toEqual([newFirst]);
      // 새 1차의 열람은 조치 타이머를 등록한다
      expect(await env.outbox.transaction((ctx) => registerActionTimer(ctx, config.alert, { notificationId: note!.id }))).toMatchObject({ kind: "REGISTERED" });
    });

    it("1단계 사건의 2차를 바꾸면 지금은 알리지 않고, 예약된 2차 전이 알림이 새 2차에게 간다. 2단계 사건이면 새 2차에게 바로 알린다", async () => {
      const w = await world({ enteredSecAgo: READ_SEC });
      const { userId: newSecond, notificationIds } = await reassign(w, 2);
      expect(notificationIds).toEqual([]);
      const { process } = worker(createFakeDispatcher());
      await process(await timerOf(w.incidentId, 1, "READ"));
      expect((await secondStepNotes(w.incidentId)).map((n) => n.userId)).toEqual([newSecond]);

      const again = await reassign(w, 2);
      expect(again.notificationIds).toHaveLength(1);
      const seconds = await secondStepNotes(w.incidentId);
      expect(seconds.map((n) => n.userId)).toEqual([newSecond, again.userId]);
      expect(seconds[1]!.title).toBe(`[낙상 의심·2차] ${RECIPIENT_NAME} 님`);
      expect(await process(await pushOf(seconds[0]!.id))).toBe("SKIPPED");
    });

    it("끝난 사건과 배정이 바뀌지 않은 단계에는 알리지 않는다", async () => {
      const w = await world();
      await act(w.incidentId);
      expect((await reassign(w, 1)).notificationIds).toEqual([]);
      const v = await world();
      expect(
        await env.outbox.transaction((ctx) => notifyReassignedAssignees(ctx, { recipientId: v.recipientId, change: { newAssignees: {} }, logger: logger() })),
      ).toEqual({ notificationIds: [] });
    });
  });
});

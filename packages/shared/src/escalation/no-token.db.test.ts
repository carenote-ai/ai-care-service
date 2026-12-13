import { randomBytes, randomUUID } from "node:crypto";
import type { QueueMessage } from "@ai-care/contracts";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createAuditLog } from "../audit/log.js";
import { createFieldCipher } from "../crypto/field-cipher.js";
import { createAuditStore } from "../db/audit-store.js";
import * as schema from "../db/schema/index.js";
import { createEmergencyCall, emergencyCallPolicyFromConfig } from "../emergency-call/report.js";
import { FakeMock119Transport } from "../emergency-call/webhook.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { renderIncidentNotification } from "../incident/notification-templates.js";
import { createLogger } from "../logger.js";
import { createCombinedDispatcher, createDbFcmTokenStore, createFcmDispatcher, type FcmClient, type FcmMessage } from "../notification/fcm-dispatcher.js";
import { createPushSendHandler, pushRetryVisibilitySec } from "../notification/push-send-handler.js";
import { createRecordingDispatcher } from "../notification/recording-dispatcher.js";
import type { OpsAlertInput } from "../ops-alert/catalog.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import { createHandlerRegistry, type ConsumerLoopDeps } from "../queue/consumer-loop.js";
import { processQueueMessage } from "../queue/consumer.js";
import type { ReceivedMessage } from "../queue/sqs.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createRecipient, createUser } from "../queue/test-fixtures.js";
import { createIncidentUpdatedNotifier } from "../realtime/incident-updated.js";
import { createMemoryRedisHub } from "../realtime/redis.js";
import { createCallCapGate } from "./call-gate.js";
import { processDlqMessage, type DlqProcessorDeps } from "./dlq.js";
import { requestFirstStep } from "./first-step.js";

// 이슈 #562: 등록된 푸시 토큰이 없는 담당자에게 보낸 체인 단계 알림은 발송 실패입니다(명세 03 F-ESC-04 2번, F-NTF-02, 부록 B 185·308번).
// 실제 FCM 발송기(토큰은 DB `push_tokens`에서 읽음)와 `PUSH_SEND` 처리기로 3번 받아 실패시킨 뒤, 같은 메시지를 DLQ 처리기(실제 119 접수 공통 함수와 게이트)에 넣어
// 1차 → 2차 → 119(모의), 119 보류의 재확인 앞당김이 이어지는지 봅니다. "[위험 지속]" 알림 전원 실패(부록 B 277번)는 `recheck.db.test.ts`에 있습니다.
// SQS는 가짜(수신 횟수를 직접 넣음), FCM은 가짜 클라이언트(불리면 기록)입니다.

const { emergencyCalls, guardians, incidents, notifications, outboxMessages, pushTokens, recipientAssignments, recipients } = schema;
const RECIPIENT_NAME = "토큰시험 대상자";

describe.skipIf(!TEST_DB_URL)("푸시 토큰이 없는 담당자의 체인 단계 알림은 발송 실패 (#562)", () => {
  let env: QueueTestEnv;
  let lines: string[];
  let fcmSent: FcmMessage[];
  const key = randomBytes(32);
  const workerCipher = createFieldCipher({ kind: "local", service: "worker", key });
  const apiCipher = createFieldCipher({ kind: "local", service: "api", key });
  const callLogger = createLogger({ service: "test", write: () => undefined });

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    lines = [];
    fcmSent = [];
    // 시스템 전체 자동 신고 상한에 앞 시험의 접수가 섞이지 않게 비웁니다.
    await env.db.delete(emergencyCalls);
  });

  const logger = () => createLogger({ service: "test", write: (line) => lines.push(line) });
  const fcmClient: FcmClient = {
    async send(message) {
      fcmSent.push(message);
      return { ok: true };
    },
  };

  /** 긴급 워커의 `PUSH_SEND` 처리: 묶음 발송기(기록·실시간 → FCM), 마지막 시도 `FAILED` 기록, 재시도 간격(F-ESC-04 1번) */
  function pushWorker() {
    const hub = createMemoryRedisHub();
    const notifyIncidentUpdated = createIncidentUpdatedNotifier({ redis: hub.client(), logger: logger() });
    const dispatcher = createCombinedDispatcher(
      createRecordingDispatcher({ db: env.db, notifyIncidentUpdated, logger: logger() }),
      createFcmDispatcher({ tokens: createDbFcmTokenStore(env.db), client: fcmClient, config: { fcmTimeoutSec: config.alert.fcm_timeout_sec, pushTtlSec: config.alert.push_ttl_sec }, logger: logger() }),
    );
    const visibility: number[] = [];
    const deleted: string[] = [];
    const deps: ConsumerLoopDeps<unknown> = {
      db: env.db,
      sqs: {
        receive: async () => [],
        delete: async (_queue, handle) => void deleted.push(handle),
        changeVisibility: async (_queue, _handle, sec) => void visibility.push(sec),
      },
      queue: "EMERGENCY",
      handler: createHandlerRegistry({
        PUSH_SEND: createPushSendHandler({ db: env.db, dispatcher, logger: logger(), dispatchTimeoutSec: config.alert.fcm_timeout_sec, sendRetryCount: config.alert.send_retry_count }),
      }),
      logger: logger(),
      retryVisibilitySec: pushRetryVisibilitySec(config.alert),
    };
    return {
      visibility,
      deleted,
      /** 같은 메시지를 수신 횟수 1·2·3으로 받습니다(SQS가 세 번째 실패 뒤 DLQ로 옮김). 처리 결과를 돌려줍니다. */
      async receiveUntilDlq(message: QueueMessage) {
        const body = JSON.stringify(message);
        const outcomes: string[] = [];
        for (let receiveCount = 1; receiveCount <= config.alert.send_retry_count; receiveCount += 1) {
          const received: ReceivedMessage = { sqsMessageId: randomUUID(), receiptHandle: `rh-${randomUUID()}`, body, receiveCount };
          outcomes.push(await processQueueMessage(deps, received));
        }
        return outcomes;
      },
    };
  }

  /** DLQ 처리기: 실제 119 접수 공통 함수(모의 웹훅)와 1단계 게이트 */
  function dlq() {
    const alerts: OpsAlertInput[] = [];
    const sendOpsAlert: DlqProcessorDeps["sendOpsAlert"] = async (input) => {
      alerts.push(input);
      return { status: "SENT", attempts: 1 };
    };
    const mock119 = new FakeMock119Transport(callLogger);
    const emergency = createEmergencyCall({
      policy: emergencyCallPolicyFromConfig(config),
      transport: mock119,
      cipher: workerCipher,
      audit: createAuditLog({ store: createAuditStore(env.db) }),
      auditTimeoutMs: config.audit.fallback_save_timeout_sec * 1000,
      sendOpsAlert,
      logger: callLogger,
      adminWebBaseUrl: "https://admin.example.test",
      gate: createCallCapGate({ alert: config.alert, logger: callLogger, sendOpsAlert }),
      clock: { nowMs: () => 0, sleep: async () => undefined },
    });
    const deps: DlqProcessorDeps = {
      db: env.db,
      outbox: env.outbox,
      sqs: { delete: async () => undefined, send: async () => undefined },
      alert: config.alert,
      logger: logger(),
      sendOpsAlert,
      report119: (outbox, request) => emergency.report(outbox, request),
    };
    return {
      alerts,
      mock119,
      process: (message: QueueMessage) => processDlqMessage(deps, { sqsMessageId: randomUUID(), receiptHandle: `dlq-${randomUUID()}`, body: JSON.stringify(message), receiveCount: 1 }),
    };
  }

  interface World {
    incidentId: string;
    recipientId: string;
    first: string;
    second: string;
    guardian: string;
    traceId: string;
  }

  /** 1·2차 담당자와 보호자(공유 알림 켜짐)가 있는 대상자의 사건. 1단계 시작(`requestFirstStep`)으로 1차 단계 알림·보호자 알림·확인 타이머를 만듭니다. 토큰은 아무도 없습니다. */
  async function world(options: { mismatch?: boolean } = {}): Promise<World> {
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const { user: guardian } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db
      .update(recipients)
      .set({ name: RECIPIENT_NAME, isGuardianAlertEnabled: true, addressDetailEnc: await apiCipher.encrypt("address", "시험 주소") })
      .where(eq(recipients.id, recipient.id));
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    await env.db.insert(guardians).values({ recipientId: recipient.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
    const traceId = `trace-${randomUUID()}`;
    const now = new Date((await env.tmp.pool.query<{ now: Date }>("SELECT now() AS now")).rows[0]!.now);
    const incidentId = await env.outbox.transaction(async (ctx) => {
      const [incident] = await ctx.tx
        .insert(incidents)
        .values({
          displayNo: `FALL-20261213-${randomUUID().slice(0, 8)}`,
          recipientId: recipient.id,
          type: "FALL",
          status: "NOTIFYING_1ST",
          escalationMode: "CHAIN",
          isTest: true,
          traceId,
          sourceEventId: randomUUID(),
          detectedAt: now,
          receivedAt: now,
          score: 90,
          verification: options.mismatch ? "MISMATCH" : "OK",
          currentStep: 1,
          stepEnteredAt: now,
          timerPhase: "READ",
          timerDueAt: new Date(now.getTime() + config.alert.read_timeout_sec * 1000),
        })
        .returning();
      await requestFirstStep(ctx, { alert: config.alert, logger: logger() }, {
        incidentId: incident!.id,
        traceId,
        recipientId: recipient.id,
        recipientName: RECIPIENT_NAME,
        isGuardianAlertEnabled: true,
        cameraLabel: "안방",
        at: now,
      });
      return incident!.id;
    });
    return { incidentId, recipientId: recipient.id, first: first.id, second: second.id, guardian: guardian.id, traceId };
  }

  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const notesOf = (incidentId: string) => env.db.select().from(notifications).where(eq(notifications.incidentId, incidentId)).orderBy(asc(notifications.createdAt));
  const noteOf = async (id: string) => (await env.db.select().from(notifications).where(eq(notifications.id, id)))[0]!;
  const callsOf = (incidentId: string) => env.db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId));
  /** 이 사건의 `PUSH_SEND` 아웃박스 메시지 */
  const pushesOf = async (incidentId: string) =>
    (await env.db.select().from(outboxMessages).orderBy(asc(outboxMessages.createdAt)))
      .map((row) => row.envelope as QueueMessage)
      .filter((m): m is Extract<QueueMessage, { type: "PUSH_SEND" }> => m.type === "PUSH_SEND" && m.incidentId === incidentId);
  const pushFor = async (incidentId: string, notificationId: string) => (await pushesOf(incidentId)).find((m) => m.payload.notificationId === notificationId);
  const stepNote = async (w: World, userId: string, step: number) => (await notesOf(w.incidentId)).find((n) => n.userId === userId && n.step === step)!;
  const holdTimersOf = async (incidentId: string) =>
    (await env.db.select().from(outboxMessages))
      .filter((row) => row.messageType === "ESCALATION_TIMER")
      .map((row) => ({ message: row.envelope as Extract<QueueMessage, { type: "ESCALATION_TIMER" }>, delaySec: row.delaySec }))
      .filter((t) => t.message.incidentId === incidentId && t.message.payload.phase === "CALL_HOLD");

  /** 1차 단계 알림을 토큰 없이 세 번 실패시키고 DLQ 처리기로 2차까지 넘깁니다. */
  async function firstStepFailsToSecond(w: World) {
    const firstNote = await stepNote(w, w.first, 1);
    const worker = pushWorker();
    expect(await worker.receiveUntilDlq((await pushFor(w.incidentId, firstNote.id))!)).toEqual(["FAILED", "FAILED", "FAILED"]);
    const handled = await dlq().process((await pushFor(w.incidentId, firstNote.id))!);
    return { firstNote, worker, handled };
  }

  it("토큰이 없는 1차 담당자 단계 알림은 FCM을 부르지 않고 실패(UNREGISTERED)로 기록되고, 재시도 간격은 2초·5초, 세 번째 실패에 FAILED로 남아 DLQ로 간다", async () => {
    const w = await world();
    const { firstNote, worker, handled } = await firstStepFailsToSecond(w);

    expect(fcmSent).toHaveLength(0);
    // F-ESC-04 1번: 1·2번째 실패는 `send_retry_delays_sec`(2초, 5초) 뒤 다시, 세 번째 실패는 0초로 바로 다시 보여 SQS가 DLQ로 옮깁니다.
    expect(worker.visibility).toEqual([...config.alert.send_retry_delays_sec.slice(0, config.alert.send_retry_count - 1), 0]);
    expect(config.alert.send_retry_delays_sec.slice(0, 2)).toEqual([2, 5]);
    // 메시지를 지우지 않습니다(지우면 DLQ로 가지 않음).
    expect(worker.deleted).toHaveLength(0);
    expect(await noteOf(firstNote.id)).toMatchObject({ status: "FAILED", failReason: "UNREGISTERED", retryCount: config.alert.send_retry_count });
    expect(handled).toEqual({ kind: "HANDLED", reason: "ADVANCED_TO_SECOND" });
  });

  it("1차 담당자 토큰 없음 → DLQ 처리기가 2차로 넘기고, 2차 담당자도 토큰이 없으면 2차 발송 실패로 119(모의, 사유 PUSH_FAILED)로 넘어간다", async () => {
    const w = await world();
    const { firstNote } = await firstStepFailsToSecond(w);
    expect((await noteOf(firstNote.id)).dlqResult).toBe("ADVANCED");
    expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2 });

    const secondNote = await stepNote(w, w.second, 2);
    const secondPush = (await pushFor(w.incidentId, secondNote.id))!;
    expect(secondPush.payload).toMatchObject({ step: 2, target: "ASSIGNEE" });
    expect(await pushWorker().receiveUntilDlq(secondPush)).toEqual(["FAILED", "FAILED", "FAILED"]);
    expect(await noteOf(secondNote.id)).toMatchObject({ status: "FAILED", failReason: "UNREGISTERED" });

    const app = dlq();
    expect(await app.process(secondPush)).toEqual({ kind: "HANDLED", reason: "ESCALATED_119" });
    const calls = await callsOf(w.incidentId);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.trigger).toBe("PUSH_FAILED");
    expect((await incidentOf(w.incidentId)).status).toBe("ESCALATED_119");
    expect(app.mock119.sent).toHaveLength(1);
    expect(fcmSent).toHaveLength(0);
  });

  it("119 보류 중 담당자 모두 토큰이 없으면 보류 알림이 전원 실패로 처리돼 alert.call_hold_unreached_wait_sec 뒤 재확인으로 앞당긴다(부록 B 306번)", async () => {
    // 점수 불일치(MISMATCH) 사건은 2차 발송 실패로 119에 바로 가지 않고 보류에 들어갑니다.
    const w = await world({ mismatch: true });
    await firstStepFailsToSecond(w);
    const secondNote = await stepNote(w, w.second, 2);
    const secondPush = (await pushFor(w.incidentId, secondNote.id))!;
    await pushWorker().receiveUntilDlq(secondPush);
    expect(await dlq().process(secondPush)).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
    const held = await incidentOf(w.incidentId);
    expect(held).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "CALL_HOLD", callHoldReason: "MISMATCH" });
    expect(held.timerDueAt!.getTime() - Date.now()).toBeGreaterThan((config.alert.call_hold_wait_min * 60 - 10) * 1000);

    // 보류 알림(1·2차 담당자, step 2)도 토큰이 없어 세 번 실패하고 DLQ로 갑니다.
    const holdPushes = (await pushesOf(w.incidentId)).filter((m) => m.payload.notificationId !== secondNote.id && m.payload.step === 2);
    expect(holdPushes).toHaveLength(2);
    const startedAtMs = Date.now();
    for (const [index, push] of holdPushes.entries()) {
      expect(await pushWorker().receiveUntilDlq(push)).toEqual(["FAILED", "FAILED", "FAILED"]);
      expect(await noteOf(push.payload.notificationId)).toMatchObject({ status: "FAILED", failReason: "UNREGISTERED" });
      expect(await dlq().process(push)).toEqual({ kind: "HANDLED", reason: "CALL_HELD" });
      if (index < holdPushes.length - 1) {
        // 다른 담당자의 보류 알림은 아직 실패가 확정되지 않았습니다: 마감은 5분 그대로입니다.
        expect((await incidentOf(w.incidentId)).timerDueAt).toEqual(held.timerDueAt);
      }
    }

    const after = await incidentOf(w.incidentId);
    expect(after).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "CALL_HOLD" });
    const waitMs = config.alert.call_hold_unreached_wait_sec * 1000;
    expect(after.timerDueAt!.getTime()).toBeGreaterThanOrEqual(startedAtMs + waitMs - 5_000);
    expect(after.timerDueAt!.getTime()).toBeLessThanOrEqual(Date.now() + waitMs + 5_000);
    const advanced = (await holdTimersOf(w.incidentId)).find((t) => new Date(t.message.payload.dueAt).getTime() === after.timerDueAt!.getTime());
    expect(advanced).toMatchObject({ delaySec: config.alert.call_hold_unreached_wait_sec, message: { payload: { step: 2, phase: "CALL_HOLD" } } });
    // 보류 중의 발송 실패만으로 119로 가지 않습니다(재확인이 정함).
    expect(await callsOf(w.incidentId)).toHaveLength(0);
  });

  it("토큰이 없는 보호자에게는 알림 행만 만들고 PUSH_SEND를 만들지 않아 DLQ·운영 알림이 생기지 않으며, 체인은 그대로 진행된다", async () => {
    const w = await world();
    const guardianNotes = (await notesOf(w.incidentId)).filter((n) => n.userId === w.guardian);
    expect(guardianNotes.map((n) => [n.type, n.status, n.step])).toEqual([["INCIDENT_GUARDIAN", "QUEUED", null]]);
    // 보호자 알림의 발송 메시지는 없고, 1차 담당자 단계 알림의 발송 메시지만 있습니다.
    const pushes = await pushesOf(w.incidentId);
    expect(pushes.map((m) => m.payload.target)).toEqual(["ASSIGNEE"]);

    // 체인: 1차 실패 → 2차 → 119. 그동안 보호자 알림은 체인 판단에 끼지 않습니다.
    await firstStepFailsToSecond(w);
    const secondNote = await stepNote(w, w.second, 2);
    const secondPush = (await pushFor(w.incidentId, secondNote.id))!;
    await pushWorker().receiveUntilDlq(secondPush);
    expect(await dlq().process(secondPush)).toEqual({ kind: "HANDLED", reason: "ESCALATED_119" });
    // 119 뒤 보호자에게 가는 "119 신고됨"도 토큰이 없으면 행만 있습니다.
    const after = (await notesOf(w.incidentId)).filter((n) => n.userId === w.guardian);
    expect(after.map((n) => n.type).sort()).toEqual(["INCIDENT_ESCALATED_119", "INCIDENT_GUARDIAN"].sort());
    const guardianIds = new Set(after.map((n) => n.id));
    expect((await pushesOf(w.incidentId)).filter((m) => guardianIds.has(m.payload.notificationId))).toHaveLength(0);
  });

  it("보호자에게 토큰이 있으면 지금처럼 PUSH_SEND(target GUARDIAN, step 없음)를 만든다", async () => {
    const w = await world();
    await env.db.insert(pushTokens).values({ userId: w.guardian, fcmToken: `tok-${randomUUID()}`, platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    const result = await env.outbox.transaction((ctx) =>
      requestIncidentNotification(ctx, {
        incidentId: w.incidentId,
        userId: w.guardian,
        type: "INCIDENT_GUARDIAN",
        step: null,
        target: "GUARDIAN",
        ...renderIncidentNotification("GUARDIAN_FALL", { recipientName: RECIPIENT_NAME, cameraLabel: "안방", at: new Date() }),
        traceId: w.traceId,
      }),
    );
    expect(result.isPushQueued).toBe(true);
    expect((await pushFor(w.incidentId, result.notificationId))?.payload).toEqual({ notificationId: result.notificationId, step: null, target: "GUARDIAN" });
  });

  it("토큰이 없는 사용자의 일반 알림은 지금처럼 PUSH_SEND를 만들지 않는다", async () => {
    const { user } = await createUser(env.db);
    const result = await env.outbox.transaction((ctx) => requestGeneralNotification(ctx, { userId: user.id, type: "ACCOUNT_APPROVED", reference: null, traceId: `trace-${randomUUID()}` }));
    expect(result.isPushQueued).toBe(false);
    const rows = (await env.db.select().from(outboxMessages)).filter((row) => (row.envelope as QueueMessage).type === "PUSH_SEND" && JSON.stringify(row.envelope).includes(result.notificationId));
    expect(rows).toHaveLength(0);
  });

  it("단계 값이 없는 담당자 알림(119 신고됨)은 토큰이 없으면 실패해 DLQ로 가지만 체인에 영향이 없고 운영 알림만 남는다 (#562 할 일 1-3, 지금 동작 확인)", async () => {
    const w = await world();
    await firstStepFailsToSecond(w);
    const secondNote = await stepNote(w, w.second, 2);
    const secondPush = (await pushFor(w.incidentId, secondNote.id))!;
    await pushWorker().receiveUntilDlq(secondPush);
    await dlq().process(secondPush);
    expect((await incidentOf(w.incidentId)).status).toBe("ESCALATED_119");

    // 119 접수 뒤 1·2차 담당자에게 간 "119 신고됨"(step 없음, target ASSIGNEE)
    const notices = (await notesOf(w.incidentId)).filter((n) => n.type === "INCIDENT_ESCALATED_119" && n.userId !== w.guardian);
    expect(notices.map((n) => n.userId).sort()).toEqual([w.first, w.second].sort());
    for (const notice of notices) {
      const push = (await pushFor(w.incidentId, notice.id))!;
      expect(push.payload).toMatchObject({ step: null, target: "ASSIGNEE" });
      expect(await pushWorker().receiveUntilDlq(push)).toEqual(["FAILED", "FAILED", "FAILED"]);
      expect(await noteOf(notice.id)).toMatchObject({ status: "FAILED", failReason: "UNREGISTERED" });
      const app = dlq();
      expect(await app.process(push)).toEqual({ kind: "HANDLED", reason: "NO_CHAIN_EFFECT" });
      // Discord 운영 알림 1건(DLQ 처리 결과). 119를 다시 부르지 않습니다.
      expect(app.alerts).toEqual([expect.objectContaining({ kind: "DLQ_MESSAGE_HANDLED", reason: "NO_CHAIN_EFFECT" })]);
      expect(app.mock119.sent).toHaveLength(0);
    }
    expect(await callsOf(w.incidentId)).toHaveLength(1);
    expect((await incidentOf(w.incidentId)).status).toBe("ESCALATED_119");
  });

  it("토큰이 하나라도 있고 FCM이 받으면 성공(SENT)이고 체인 전이가 생기지 않는다", async () => {
    const w = await world();
    await env.db.insert(pushTokens).values({ userId: w.first, fcmToken: `tok-${randomUUID()}`, platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    const firstNote = await stepNote(w, w.first, 1);
    expect((await pushWorker().receiveUntilDlq((await pushFor(w.incidentId, firstNote.id))!))[0]).toBe("PROCESSED");
    expect(fcmSent).toHaveLength(1);
    expect((await noteOf(firstNote.id)).status).toBe("SENT");
    expect(await incidentOf(w.incidentId)).toMatchObject({ status: "NOTIFYING_1ST", currentStep: 1 });
    expect(await env.db.select().from(notifications).where(and(eq(notifications.incidentId, w.incidentId), eq(notifications.step, 2)))).toHaveLength(0);
  });
});

import { randomUUID } from "node:crypto";
import type { QueueMessage } from "@ai-care/contracts";
import { and, asc, count, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { createEscalationPhaseRegistry } from "../escalation/phase-registry.js";
import { createStepTimeoutHandlers } from "../escalation/step-timeout.js";
import { createEscalationTimerGuard, createEscalationTimerHandler } from "../escalation/timer-handler.js";
import { readTimerDueAt, scheduleReadTimer } from "../escalation/timers.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { renderIncidentNotification } from "../incident/notification-templates.js";
import { createLogger } from "../logger.js";
import { createOpsAlerter } from "../ops-alert/send.js";
import { createPgDedupe } from "../ops-alert/dedupe.js";
import { FakeOpsAlertTransport } from "../ops-alert/transport.js";
import { createChainStepGuard } from "../queue/chain-guard.js";
import { createHandlerRegistry, type ConsumerLoopDeps } from "../queue/consumer-loop.js";
import { processQueueMessage } from "../queue/consumer.js";
import type { ReceivedMessage } from "../queue/sqs.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createRecipient, createUser } from "../queue/test-fixtures.js";
import { REALTIME_CHANNEL } from "../realtime/bus.js";
import { createIncidentUpdatedNotifier } from "../realtime/incident-updated.js";
import { createMemoryRedisHub } from "../realtime/redis.js";
import type { NotificationDispatcher } from "./dispatcher.js";
import { createCombinedDispatcher, createDbFcmTokenStore, createFcmDispatcher, createFcmHttpClient, type FcmClient, type FcmMessage, type FcmSendOutcome } from "./fcm-dispatcher.js";
import { createPushSendHandler } from "./push-send-handler.js";
import { createRecordingDispatcher } from "./recording-dispatcher.js";

// 이슈 #98 중간발표 범위의 DB 시험 + 개발 작업 가이드 5-4 체인 시나리오 가운데 FCM과 닿는 것.
// 실제 FCM은 부르지 않고 가짜 클라이언트를 씁니다. `TEST_DB_URL`이 있을 때만 돕니다.

const { incidents, notifications, pushTokens, recipientAssignments, processedMessages } = schema;
const RECIPIENT_NAME = "테스트 대상자";
const READ_SEC = config.alert.read_timeout_sec;

describe.skipIf(!TEST_DB_URL)("FCM 발송과 체인 (#98 중간발표)", () => {
  let env: QueueTestEnv;
  let lines: string[];
  let deleted: string[];
  let published: string[];
  let sent: FcmMessage[];

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(() => {
    lines = [];
    deleted = [];
    published = [];
    sent = [];
  });

  const logger = () => createLogger({ service: "test", write: (line) => lines.push(line) });
  const received = (message: QueueMessage): ReceivedMessage => ({
    sqsMessageId: randomUUID(),
    receiptHandle: `handle-${randomUUID()}`,
    body: JSON.stringify(message),
    receiveCount: 1,
  });

  /** 워커 한 대: 실제 묶음 발송기(기록+실시간 → FCM)와 `PUSH_SEND`·`ESCALATION_TIMER` 처리기 */
  async function worker(client: FcmClient, options: { timeoutSec?: number } = {}) {
    const hub = createMemoryRedisHub();
    await hub.client().subscribe(REALTIME_CHANNEL, (m) => void published.push(m));
    const notifyIncidentUpdated = createIncidentUpdatedNotifier({ redis: hub.client(), logger: logger() });
    const dispatcher: NotificationDispatcher = createCombinedDispatcher(
      createRecordingDispatcher({ db: env.db, notifyIncidentUpdated, logger: logger() }),
      createFcmDispatcher({ tokens: createDbFcmTokenStore(env.db), client, config: { fcmTimeoutSec: config.alert.fcm_timeout_sec, pushTtlSec: config.alert.push_ttl_sec }, logger: logger() }),
    );
    const sendOpsAlert = createOpsAlerter({
      transport: new FakeOpsAlertTransport(logger()),
      dedupe: createPgDedupe(env.tmp.pool),
      logger: logger(),
      policy: { attempts: 1, delaysSec: [], timeoutSec: 1 },
    });
    const registry = createEscalationPhaseRegistry(createStepTimeoutHandlers({ alert: config.alert, logger: logger() }));
    const chainGuard = createChainStepGuard(env.db);
    const timerGuard = createEscalationTimerGuard(env.db);
    const deps: ConsumerLoopDeps<unknown> = {
      db: env.db,
      sqs: { receive: async () => [], delete: async (_queue, handle) => void deleted.push(handle) },
      queue: "EMERGENCY",
      handler: createHandlerRegistry({
        PUSH_SEND: createPushSendHandler({ db: env.db, dispatcher, logger: logger(), dispatchTimeoutSec: options.timeoutSec ?? config.alert.fcm_timeout_sec }),
        ESCALATION_TIMER: createEscalationTimerHandler({ db: env.db, outbox: env.outbox, registry, sendOpsAlert, logger: logger(), notifyIncidentUpdated }),
      }),
      logger: logger(),
      shouldProcess: async (message) => (await chainGuard(message)) && (await timerGuard(message)),
    };
    return {
      process: async (message: QueueMessage) => {
        const outcome = await processQueueMessage(deps, received(message));
        await new Promise((resolve) => setImmediate(resolve));
        return outcome;
      },
    };
  }

  const clientOf = (outcome: (message: FcmMessage) => FcmSendOutcome | Promise<FcmSendOutcome>): FcmClient => ({
    async send(message) {
      sent.push(message);
      return outcome(message);
    },
  });

  interface World {
    incidentId: string;
    recipientId: string;
    first: string;
    second: string;
    traceId: string;
  }

  /** 1차 진행 중 사건(#100과 같은 모양): 1차 단계 알림 + 1단계 확인 타이머. 마감이 이미 지난 것으로 둡니다. */
  async function world(): Promise<World> {
    const { agency, user: first } = await createUser(env.db);
    const { user: second } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: second.id, alertPriority: 2 },
    ]);
    const traceId = `trace-${randomUUID()}`;
    const dbNow = new Date((await env.tmp.pool.query<{ now: Date }>("SELECT now() AS now")).rows[0]!.now).getTime();
    const stepEnteredAt = new Date(dbNow - READ_SEC * 1000);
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
    return { incidentId, recipientId: recipient.id, first: first.id, second: second.id, traceId };
  }

  const addToken = async (userId: string, fcmToken = `tok-${randomUUID()}`) => {
    await env.db.insert(pushTokens).values({ userId, fcmToken, platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    return fcmToken;
  };
  const notesOf = (incidentId: string) => env.db.select().from(notifications).where(eq(notifications.incidentId, incidentId)).orderBy(asc(notifications.createdAt));
  const noteFor = async (w: World, userId: string, step: number) => (await notesOf(w.incidentId)).find((n) => n.userId === userId && n.step === step)!;
  const pushOf = async (notificationId: string) =>
    (await env.tmp.pool.query<{ envelope: QueueMessage }>("SELECT envelope FROM outbox_messages WHERE envelope->'payload'->>'notificationId' = $1", [notificationId])).rows[0]!.envelope;
  const timerOf = async (incidentId: string, step: number) =>
    (await env.tmp.pool.query<{ envelope: QueueMessage }>("SELECT envelope FROM outbox_messages WHERE message_type = 'ESCALATION_TIMER' AND envelope->>'incidentId' = $1 AND envelope->'payload'->>'step' = $2", [incidentId, String(step)]))
      .rows[0]!.envelope;
  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const tokenCount = async (userId: string) => (await env.db.select({ n: count() }).from(pushTokens).where(eq(pushTokens.userId, userId)))[0]!.n;
  const keyCount = async (key: string) => (await env.db.select({ n: count() }).from(processedMessages).where(eq(processedMessages.idempotencyKey, key)))[0]!.n;
  const bus = () => published.map((p) => JSON.parse(p) as { kind: string; payload: Record<string, unknown> });

  // #562: 토큰이 없으면 발송 실패입니다(F-ESC-04 2번, 부록 B 308번). 전에는 시연 체인이 멈추지 않게 SENT로 두었습니다.
  it("토큰이 없는 담당자: FCM을 부르지 않고도 WebSocket INCIDENT_UPDATED가 나가고, 발송은 실패(UNREGISTERED)로 남아 메시지를 지우지 않는다", async () => {
    const w = await world();
    const note = await noteFor(w, w.first, 1);
    const { process } = await worker(clientOf(() => ({ ok: true })));

    expect(await process(await pushOf(note.id))).toBe("FAILED");

    expect(sent).toHaveLength(0);
    expect((await env.db.select().from(notifications).where(eq(notifications.id, note.id)))[0]!).toMatchObject({ status: "QUEUED", failReason: "UNREGISTERED", retryCount: 1 });
    expect(deleted).toHaveLength(0);
    expect(bus().map((m) => m.kind)).toEqual(["INCIDENT_UPDATED"]);
    expect(bus()[0]!.payload).toMatchObject({ incidentId: w.incidentId, status: "NOTIFYING_1ST", step: 1, isNew: false });
  });

  it("토큰이 있으면 FCM이 받아 SENT가 되고, 같은 메시지가 다시 와도 다시 보내지 않는다(데이터에 이름·주소·recipientId·title·body 없음)", async () => {
    const w = await world();
    const token = await addToken(w.first);
    const note = await noteFor(w, w.first, 1);
    const message = await pushOf(note.id);
    const { process } = await worker(clientOf(() => ({ ok: true })));

    expect(await process(message)).toBe("PROCESSED");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.token).toBe(token);
    expect(sent[0]!.android).toEqual({ priority: "HIGH", ttl: `${config.alert.push_ttl_sec}s` });
    expect(sent[0]!.data).toMatchObject({ notificationId: note.id, type: "INCIDENT_STEP", channel: "EMERGENCY", incidentId: w.incidentId });
    expect(Object.keys(sent[0]!.data).sort()).toEqual(["channel", "incidentId", "notificationId", "type"]);
    expect(JSON.stringify(sent[0])).not.toMatch(new RegExp(`${RECIPIENT_NAME}|recipientId|title|body|collapse`));
    expect((await env.db.select().from(notifications).where(eq(notifications.id, note.id)))[0]!.status).toBe("SENT");
    expect(await keyCount(message.idempotencyKey)).toBe(1);

    // 같은 메시지를 한 번 더 받아도 FCM에 다시 보내지 않는다
    await process(message);
    expect(sent).toHaveLength(1);
  });

  it("무효 토큰 응답이면 그 토큰 행만 지워지고, 다른 토큰이 받으면 SENT다", async () => {
    const w = await world();
    const dead = await addToken(w.first);
    const live = await addToken(w.first);
    const note = await noteFor(w, w.first, 1);
    const { process } = await worker(clientOf((m) => (m.token === dead ? { ok: false, code: "UNREGISTERED" } : { ok: true })));

    expect(await process(await pushOf(note.id))).toBe("PROCESSED");

    const rows = await env.db.select({ fcmToken: pushTokens.fcmToken }).from(pushTokens).where(eq(pushTokens.userId, w.first));
    expect(rows.map((r) => r.fcmToken)).toEqual([live]);
    expect((await env.db.select().from(notifications).where(eq(notifications.id, note.id)))[0]!.status).toBe("SENT");
    expect(lines.join("\n")).not.toContain(dead);
  });

  it("FCM이 모두 실패해도 WebSocket 알림은 이미 나갔고, 알림은 QUEUED로 남아 메시지를 지우지 않으며, 사건·마감은 그대로다. 다음에 성공하면 SENT", async () => {
    const w = await world();
    await addToken(w.first);
    const note = await noteFor(w, w.first, 1);
    const message = await pushOf(note.id);
    const before = await incidentOf(w.incidentId);
    let healthy = false;
    const { process } = await worker(clientOf(() => (healthy ? { ok: true } : { ok: false, code: "FCM_UNAVAILABLE" })));

    expect(await process(message)).toBe("FAILED");

    expect(bus().map((m) => m.kind)).toEqual(["INCIDENT_UPDATED"]);
    const row = (await env.db.select().from(notifications).where(eq(notifications.id, note.id)))[0]!;
    expect(row).toMatchObject({ status: "QUEUED", failReason: "FCM_UNAVAILABLE", retryCount: 1 });
    expect(deleted).toHaveLength(0);
    expect(await keyCount(message.idempotencyKey)).toBe(0);
    const after = await incidentOf(w.incidentId);
    expect([after.status, after.currentStep, after.timerDueAt?.getTime()]).toEqual([before.status, before.currentStep, before.timerDueAt?.getTime()]);

    healthy = true;
    expect(await process(message)).toBe("PROCESSED");
    expect((await env.db.select().from(notifications).where(eq(notifications.id, note.id)))[0]!.status).toBe("SENT");
  });

  it("FCM이 응답하지 않아도(제한시간 초과) 1차→2차 전이와 2차 알림의 WebSocket이 지금처럼 진행되고 2차 확인 타이머가 저장된다", async () => {
    const w = await world();
    await addToken(w.first);
    await addToken(w.second);
    const hang = clientOf(() => new Promise<FcmSendOutcome>(() => undefined));
    const { process } = await worker(hang, { timeoutSec: 0.2 });

    // 1차 발송: FCM이 멈춰 실패(재시도 대기), WebSocket은 나갔다
    const first = await noteFor(w, w.first, 1);
    expect(await process(await pushOf(first.id))).toBe("FAILED");
    expect(bus()).toHaveLength(1);

    // 1차 확인 타이머가 만료되면 FCM 상태와 상관없이 2차로 넘어간다
    expect(await process(await timerOf(w.incidentId, 1))).toBe("PROCESSED");
    const mid = await incidentOf(w.incidentId);
    expect(mid).toMatchObject({ status: "NOTIFYING_2ND", currentStep: 2 });
    const second = await noteFor(w, w.second, 2);
    expect(second.status).toBe("QUEUED");

    // 2차 발송도 FCM이 멈췄지만 WebSocket은 나가고, 2차 확인 타이머가 만료되면 재확인 단계로 넘어간다
    expect(await process(await pushOf(second.id))).toBe("FAILED");
    expect(bus().filter((m) => m.kind === "INCIDENT_UPDATED").length).toBeGreaterThanOrEqual(3);
    expect(await process(await timerOf(w.incidentId, 2))).toBe("PROCESSED");
    expect((await incidentOf(w.incidentId)).timerPhase).toBe("RECHECK");
  });

  it("FCM이 바깥 제한시간 안에 응답하지 않으면 안쪽이 먼저 끝나 fail_reason이 FCM_TIMEOUT으로 남는다", async () => {
    const w = await world();
    await addToken(w.first);
    const note = await noteFor(w, w.first, 1);
    // 응답이 영영 오지 않는 가짜 FCM(HTTP 클라이언트의 제한시간이 바깥보다 먼저 와야 한다)
    const hangingFetch: typeof fetch = (_url, init) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "TimeoutError"))));
    const client = createFcmHttpClient({ getAccessToken: async () => "access", getProjectId: async () => "demo", fetchFn: hangingFetch });
    const { process } = await worker(client, { timeoutSec: 1 });
    expect(await process(await pushOf(note.id))).toBe("FAILED");
    expect((await env.db.select().from(notifications).where(eq(notifications.id, note.id)))[0]!.failReason).toBe("FCM_TIMEOUT");
  });

  it("FCM 실패 결과(failReason)에는 토큰·ackToken 값이 없다", async () => {
    const w = await world();
    const token = await addToken(w.first);
    const note = await noteFor(w, w.first, 1);
    const { process } = await worker(clientOf(() => ({ ok: false, code: "FCM_REJECTED" })));
    expect(await process(await pushOf(note.id))).toBe("FAILED");
    const row = (await env.db.select().from(notifications).where(and(eq(notifications.id, note.id))))[0]!;
    expect(row.failReason).toBe("FCM_REJECTED");
    expect(lines.join("\n")).not.toContain(token);
    expect(await tokenCount(w.first)).toBe(1);
  });
});

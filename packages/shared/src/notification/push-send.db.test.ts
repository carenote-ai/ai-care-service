import { randomUUID } from "node:crypto";
import type { QueueMessage } from "@ai-care/contracts";
import { and, count, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { renderIncidentNotification } from "../incident/notification-templates.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { createLogger } from "../logger.js";
import { createChainStepGuard } from "../queue/chain-guard.js";
import { createHandlerRegistry, pollQueueOnce, type ConsumerLoopDeps } from "../queue/consumer-loop.js";
import { processQueueMessage, type MessageHandler } from "../queue/consumer.js";
import { createEnvelope } from "../queue/envelope.js";
import type { ReceivedMessage } from "../queue/sqs.js";
import { setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createRecipient, createUser } from "../queue/test-fixtures.js";
import { createIncidentUpdatedNotifier } from "../realtime/incident-updated.js";
import { createMemoryRedisHub } from "../realtime/redis.js";
import { REALTIME_CHANNEL } from "../realtime/bus.js";
import { createFakeDispatcher, type FakeDispatcher } from "./fake-dispatcher.js";
import { createPushSendHandler, type PushSendResult } from "./push-send-handler.js";
import { createRecordingDispatcher } from "./recording-dispatcher.js";

// 이슈 #102 완료 조건을 실제 PostgreSQL로 확인합니다(개발 작업 가이드 5-4의 체인·큐 시나리오 가운데 이 이슈의 것).
// SQS는 메모리 큐, 발송기는 가짜(실패를 낼 수 있음)입니다. `TEST_DB_URL`이 있을 때만 돕니다.

const { guardians, incidents, notificationEvents, notifications, processedMessages } = schema;
const RECIPIENT_NAME = "테스트 대상자";

describe.skipIf(!TEST_DB_URL)("1차·보호자 알림 발송 (#102)", () => {
  let env: QueueTestEnv;
  let lines: string[];
  let deleted: string[];
  let pending: ReceivedMessage[];

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(() => {
    lines = [];
    deleted = [];
    pending = [];
  });

  const logger = () => createLogger({ service: "test", write: (line) => lines.push(line) });
  const memorySqs = { receive: async () => pending.splice(0, 10), delete: async (_queue: string, handle: string) => void deleted.push(handle) };
  const received = (message: QueueMessage): ReceivedMessage => ({
    sqsMessageId: randomUUID(),
    receiptHandle: `handle-${randomUUID()}`,
    body: JSON.stringify(message),
    receiveCount: 1,
  });

  /** 처리 도구: 가짜 발송기 + 실제 `PUSH_SEND` 처리기 */
  function setup(dispatcher: FakeDispatcher, options: { timeoutSec?: number; handler?: (real: MessageHandler<PushSendResult>) => MessageHandler<PushSendResult> } = {}) {
    const real = createPushSendHandler({ db: env.db, dispatcher, logger: logger(), dispatchTimeoutSec: options.timeoutSec ?? 5 });
    const handler = options.handler ? options.handler(real) : real;
    const deps: ConsumerLoopDeps<unknown> = {
      db: env.db,
      sqs: { receive: memorySqs.receive, delete: async (queue, handle) => memorySqs.delete(queue, handle) },
      queue: "EMERGENCY",
      handler: createHandlerRegistry({ PUSH_SEND: handler }),
      logger: logger(),
      shouldProcess: createChainStepGuard(env.db),
    };
    return deps;
  }

  interface World {
    incidentId: string;
    recipientId: string;
    first: string;
    guardianIds: string[];
    deviceSentAt: Date;
  }

  /** 사건 하나(1차 진행 중)와 1차 담당자, 연결된 보호자 `guardianCount`명. 알림과 `PUSH_SEND`는 #100과 같은 함수로 만듭니다. */
  /**
   * `lateRecordChainAfterSec`: 늦은 기록으로 생긴 사건에 제때 온 낙상이 붙어 그만큼 뒤에 1차가 시작된 사건(`startLateRecordChain`).
   * 없으면 #100처럼 사건을 받을 때 1차가 바로 시작됩니다(`step_entered_at` = `received_at`).
   */
  async function world(options: { guardianCount?: number; deviceSentAt?: Date; lateRecordChainAfterSec?: number } = {}): Promise<World> {
    const { agency, user: first } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    const incident = await createIncident(env.db, recipient.id, "NOTIFYING_1ST");
    const deviceSentAt = options.deviceSentAt ?? new Date(Date.now() - 3000);
    const late = options.lateRecordChainAfterSec;
    const stepEnteredAt = late === undefined ? incident.receivedAt : new Date(incident.receivedAt.getTime() + late * 1000);
    await env.db
      .update(incidents)
      .set({ currentStep: 1, stepEnteredAt, deviceSentAt, lateBySec: late === undefined ? 0 : late })
      .where(eq(incidents.id, incident.id));
    const guardianIds: string[] = [];
    for (let i = 0; i < (options.guardianCount ?? 0); i += 1) {
      const { user } = await createUser(env.db);
      await env.db.insert(guardians).values({ recipientId: recipient.id, userId: user.id, relationship: "자녀", linkedAt: new Date() });
      guardianIds.push(user.id);
    }
    return { incidentId: incident.id, recipientId: recipient.id, first: first.id, guardianIds, deviceSentAt };
  }

  /** 1차 담당자 알림과 보호자 알림을 만들고 큐에 올릴 메시지를 돌려줍니다. */
  async function notify(w: World): Promise<{ firstMessage: QueueMessage; guardianMessages: QueueMessage[]; firstId: string; guardianNotificationIds: string[] }> {
    const text = { recipientName: RECIPIENT_NAME, cameraLabel: "안방", at: new Date() };
    const traceId = `trace-${randomUUID()}`;
    const created = await env.outbox.transaction(async (ctx) => {
      const first = await requestIncidentNotification(ctx, {
        incidentId: w.incidentId,
        userId: w.first,
        type: "INCIDENT_STEP",
        step: 1,
        target: "ASSIGNEE",
        ...renderIncidentNotification("STEP_FALL", text),
        traceId,
      });
      const guardianNotificationIds: string[] = [];
      for (const userId of w.guardianIds) {
        const g = await requestIncidentNotification(ctx, {
          incidentId: w.incidentId,
          userId,
          type: "INCIDENT_GUARDIAN",
          step: null,
          target: "GUARDIAN",
          ...renderIncidentNotification("GUARDIAN_FALL", text),
          traceId,
        });
        guardianNotificationIds.push(g.notificationId);
      }
      return { firstId: first.notificationId, guardianNotificationIds };
    });
    const envelopeOf = async (notificationId: string): Promise<QueueMessage> => {
      const result = await env.tmp.pool.query<{ envelope: QueueMessage }>("SELECT envelope FROM outbox_messages WHERE envelope->'payload'->>'notificationId' = $1", [notificationId]);
      return result.rows[0]!.envelope;
    };
    return {
      firstId: created.firstId,
      guardianNotificationIds: created.guardianNotificationIds,
      firstMessage: await envelopeOf(created.firstId),
      guardianMessages: await Promise.all(created.guardianNotificationIds.map(envelopeOf)),
    };
  }

  const rowOf = async (id: string) => (await env.db.select().from(notifications).where(eq(notifications.id, id)))[0]!;
  const keyCount = async (key: string) => (await env.db.select({ n: count() }).from(processedMessages).where(eq(processedMessages.idempotencyKey, key)))[0]?.n ?? 0;
  const eventCount = async (id: string, status: "SENT") =>
    (await env.db.select({ n: count() }).from(notificationEvents).where(and(eq(notificationEvents.notificationId, id), eq(notificationEvents.status, status))))[0]?.n ?? 0;
  const incidentOf = async (id: string) => (await env.db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const logged = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);

  it("1차 담당자 PUSH_SEND를 처리하면 알림이 SENT가 되고 SENT 이력·중복 방지 키·단계 알림 시각이 한 번에 저장되고 메시지가 지워진다", async () => {
    const w = await world();
    const { firstId, firstMessage } = await notify(w);
    const acceptedAt = new Date(w.deviceSentAt.getTime() + 2500);
    const dispatcher = createFakeDispatcher({ now: () => acceptedAt });
    const deps = setup(dispatcher);
    pending.push(received(firstMessage));

    expect(await pollQueueOnce(deps)).toEqual(["PROCESSED"]);

    const row = await rowOf(firstId);
    expect(row.status).toBe("SENT");
    expect(await keyCount(firstMessage.idempotencyKey)).toBe(1);
    expect(await eventCount(firstId, "SENT")).toBe(1);
    const [event] = await env.db
      .select()
      .from(notificationEvents)
      .where(and(eq(notificationEvents.notificationId, firstId), eq(notificationEvents.status, "SENT")));
    expect(event?.source).toBe("WORKER");
    expect(event?.occurredAt.getTime()).toBe(acceptedAt.getTime());
    expect((await incidentOf(w.incidentId)).step1NotifiedAt?.getTime()).toBe(acceptedAt.getTime());
    expect(deleted).toHaveLength(1);
  });

  it("발송기에는 알림 ID와 분류만 넘기고, 문구·이름은 넘기지도 로그에 남기지도 않는다", async () => {
    const w = await world({ guardianCount: 1 });
    const { firstMessage, guardianMessages } = await notify(w);
    const dispatcher = createFakeDispatcher();
    pending.push(received(firstMessage), received(guardianMessages[0]!));
    await pollQueueOnce(setup(dispatcher));

    expect(dispatcher.requests).toHaveLength(2);
    for (const request of dispatcher.requests) {
      expect(Object.keys(request).sort()).toEqual(["ackToken", "channel", "deadlineAtMs", "incidentId", "notificationId", "step", "target", "traceId", "type", "userId"]);
      expect(JSON.stringify(request)).not.toContain(RECIPIENT_NAME);
    }
    expect(JSON.stringify(firstMessage)).not.toContain(RECIPIENT_NAME);
    expect(JSON.stringify(firstMessage.payload)).not.toMatch(/title|body/);
    expect(lines.join("\n")).not.toContain(RECIPIENT_NAME);
    expect(lines.join("\n")).not.toMatch(/"(title|body)"/);
  });

  it("같은 메시지가 두 번 오면 두 번째는 발송 없이 지우고, 키는 하나만 있다", async () => {
    const w = await world();
    const { firstId, firstMessage } = await notify(w);
    const dispatcher = createFakeDispatcher();
    const deps = setup(dispatcher);
    pending.push(received(firstMessage), received(firstMessage));

    // 같은 배치에서 동시에 오면 둘 다 처리 전 확인을 통과할 수 있습니다. 그래도 키와 `SENT`는 한 번만 저장됩니다.
    const outcomes = await pollQueueOnce(deps);
    expect([...outcomes].sort()).toEqual(expect.arrayContaining(["PROCESSED"]));
    expect(await keyCount(firstMessage.idempotencyKey)).toBe(1);
    expect(await eventCount(firstId, "SENT")).toBe(1);

    // 그 뒤에 다시 오면 발송 없이 막고 지웁니다.
    const before = dispatcher.requests.length;
    pending.push(received(firstMessage));
    expect(await pollQueueOnce(deps)).toEqual(["DUPLICATE"]);
    expect(dispatcher.requests).toHaveLength(before);
    expect(await keyCount(firstMessage.idempotencyKey)).toBe(1);
  });

  it("발송기가 받은 직후 SENT 저장 단계에서 워커가 멈추면 SENT와 키가 둘 다 없고, 다시 처리하면 둘 다 저장된다(알림은 한 번 더 갈 수 있다)", async () => {
    const w = await world();
    const { firstId, firstMessage } = await notify(w);
    const dispatcher = createFakeDispatcher();
    let crash = true;
    const deps = setup(dispatcher, {
      handler: (real) => ({
        execute: (m) => real.execute(m),
        async commit(tx, m, result) {
          await real.commit(tx, m, result); // SENT·이력·단계 시각까지 쓰고 나서
          if (crash) {
            throw new Error("워커가 멈춤"); // 키 저장 직전에 멈춤
          }
        },
      }),
    });

    pending.push(received(firstMessage));
    expect(await pollQueueOnce(deps)).toEqual(["FAILED"]);
    // 한쪽만 저장되는 경우가 없다: 트랜잭션이 통째로 되돌려졌다
    expect((await rowOf(firstId)).status).toBe("QUEUED");
    expect(await keyCount(firstMessage.idempotencyKey)).toBe(0);
    expect(await eventCount(firstId, "SENT")).toBe(0);
    expect((await incidentOf(w.incidentId)).step1NotifiedAt).toBeNull();
    expect(deleted).toHaveLength(0);

    crash = false;
    pending.push(received(firstMessage));
    expect(await pollQueueOnce(deps)).toEqual(["PROCESSED"]);
    expect(dispatcher.requests).toHaveLength(2); // 같은 푸시가 한 번 더 갔다(앱이 같은 알림 ID를 한 번만 보여 줌)
    expect((await rowOf(firstId)).status).toBe("SENT");
    expect(await keyCount(firstMessage.idempotencyKey)).toBe(1);
    expect(await eventCount(firstId, "SENT")).toBe(1);
  });

  it("보호자 발송이 실패해도 1차 담당자 발송은 계속되고 1차 알림은 SENT로 남으며, 사건과 마감은 그대로다", async () => {
    const w = await world({ guardianCount: 2 });
    const { firstId, firstMessage, guardianMessages, guardianNotificationIds } = await notify(w);
    const before = await incidentOf(w.incidentId);
    const dispatcher = createFakeDispatcher({ shouldFail: (request) => request.target === "GUARDIAN" });
    pending.push(...guardianMessages.map(received), received(firstMessage)); // 보호자 메시지가 먼저 와도

    const outcomes = await pollQueueOnce(setup(dispatcher));

    expect(outcomes.filter((o) => o === "FAILED")).toHaveLength(2);
    expect(outcomes.filter((o) => o === "PROCESSED")).toHaveLength(1);
    expect((await rowOf(firstId)).status).toBe("SENT");
    expect(await keyCount(firstMessage.idempotencyKey)).toBe(1);
    for (const [index, id] of guardianNotificationIds.entries()) {
      const row = await rowOf(id);
      expect(row.status).toBe("QUEUED"); // 실패한 보호자 알림은 다시 시도하게 남음
      expect(row.retryCount).toBe(1);
      expect(row.failReason).toBe("FAKE_DISPATCH_FAILURE");
      expect(await keyCount(guardianMessages[index]!.idempotencyKey)).toBe(0);
    }
    expect(deleted).toHaveLength(1); // 1차 메시지만 지워짐
    const after = await incidentOf(w.incidentId);
    expect(after.status).toBe(before.status);
    expect(after.currentStep).toBe(before.currentStep);
    expect(after.timerDueAt?.getTime() ?? null).toBe(before.timerDueAt?.getTime() ?? null);
  });

  it("1차 담당자 발송이 실패하면 키를 남기지 않고 다시 시도하게 두며, 다음에 성공하면 저장한다", async () => {
    const w = await world();
    const { firstId, firstMessage } = await notify(w);
    const dispatcher = createFakeDispatcher({ shouldFail: (_request, attempt) => attempt === 1 });
    const deps = setup(dispatcher);

    pending.push(received(firstMessage));
    expect(await pollQueueOnce(deps)).toEqual(["FAILED"]);
    expect((await rowOf(firstId)).status).toBe("QUEUED");
    expect(await keyCount(firstMessage.idempotencyKey)).toBe(0);
    expect(deleted).toHaveLength(0);

    pending.push(received(firstMessage));
    expect(await pollQueueOnce(deps)).toEqual(["PROCESSED"]);
    expect((await rowOf(firstId)).status).toBe("SENT");
    expect((await rowOf(firstId)).retryCount).toBe(1);
  });

  it("발송기가 제한시간 안에 답하지 않으면 실패로 보고 사유 코드만 남긴다", async () => {
    const w = await world();
    const { firstId, firstMessage } = await notify(w);
    const dispatcher = createFakeDispatcher({ delayMs: 300 });
    pending.push(received(firstMessage));

    expect(await pollQueueOnce(setup(dispatcher, { timeoutSec: 0.05 }))).toEqual(["FAILED"]);
    const row = await rowOf(firstId);
    expect(row.status).toBe("QUEUED");
    expect(row.failReason).toBe("DISPATCH_TIMEOUT");
    expect(await keyCount(firstMessage.idempotencyKey)).toBe(0);
  });

  it("끝난 사건의 1차 단계 발송은 보내지 않고 지우지만, 보호자 알림은 사건 상태와 상관없이 보낸다", async () => {
    const w = await world({ guardianCount: 1 });
    const { firstId, firstMessage, guardianMessages, guardianNotificationIds } = await notify(w);
    await env.db.update(incidents).set({ status: "RESOLVED" }).where(eq(incidents.id, w.incidentId));
    const dispatcher = createFakeDispatcher();
    pending.push(received(firstMessage), received(guardianMessages[0]!));

    const outcomes = await pollQueueOnce(setup(dispatcher));

    expect([...outcomes].sort()).toEqual(["PROCESSED", "SKIPPED"]);
    expect((await rowOf(firstId)).status).toBe("QUEUED");
    expect((await rowOf(guardianNotificationIds[0]!)).status).toBe("SENT");
    expect(dispatcher.accepted.map((r) => r.target)).toEqual(["GUARDIAN"]);
  });

  it("이미 DELIVERED로 올라온 알림은 다시 보내지 않고 상태를 되돌리지 않으며 키만 저장한다", async () => {
    const w = await world();
    const { firstId, firstMessage } = await notify(w);
    await env.db.update(notifications).set({ status: "DELIVERED" }).where(eq(notifications.id, firstId));
    const dispatcher = createFakeDispatcher();
    pending.push(received(firstMessage));

    expect(await pollQueueOnce(setup(dispatcher))).toEqual(["PROCESSED"]);
    expect(dispatcher.requests).toHaveLength(0);
    expect((await rowOf(firstId)).status).toBe("DELIVERED");
    expect(await keyCount(firstMessage.idempotencyKey)).toBe(1);
  });

  it("감지 이벤트 전송 시각부터 발송기가 받은 시각까지 걸린 시간이 사건마다 기록된다", async () => {
    const sentAt = new Date("2026-12-08T05:00:00.000Z");
    const w = await world({ deviceSentAt: sentAt });
    const { firstMessage } = await notify(w);
    const dispatcher = createFakeDispatcher({ now: () => new Date(sentAt.getTime() + 1234) });
    pending.push(received(firstMessage));
    await pollQueueOnce(setup(dispatcher));

    const log = logged().find((l) => l.msg === "알림 발송기가 받음");
    expect(log?.firstNotifyLatencyMs).toBe(1234);
    expect(log?.incidentId).toBe(w.incidentId);
    // DB에서도 같은 값을 읽을 수 있다(단계 알림 시각 − 감지 폰 전송 시각)
    const incident = await incidentOf(w.incidentId);
    expect(incident.step1NotifiedAt!.getTime() - incident.deviceSentAt!.getTime()).toBe(1234);
  });

  it("늦은 기록에 제때 온 낙상이 붙어 나중에 1차가 시작된 사건은 기다린 시간이 섞이므로 지표를 남기지 않지만, SENT와 단계 알림 시각은 저장한다", async () => {
    const sentAt = new Date(Date.now() - 15 * 60 * 1000);
    const w = await world({ deviceSentAt: sentAt, lateRecordChainAfterSec: 15 * 60 });
    const { firstMessage, firstId } = await notify(w);
    pending.push(received(firstMessage));
    expect(await pollQueueOnce(setup(createFakeDispatcher()))).toEqual(["PROCESSED"]);

    expect(logged().find((l) => l.msg === "알림 발송기가 받음")).toBeDefined();
    expect(logged().some((l) => "firstNotifyLatencyMs" in l)).toBe(false);
    expect((await rowOf(firstId)).status).toBe("SENT");
    expect((await incidentOf(w.incidentId)).step1NotifiedAt).not.toBeNull();
  });

  it("보호자 알림에는 지표를 남기지 않고 단계 알림 시각도 건드리지 않는다", async () => {
    const w = await world({ guardianCount: 1 });
    const { guardianMessages } = await notify(w);
    pending.push(received(guardianMessages[0]!));
    await pollQueueOnce(setup(createFakeDispatcher()));
    expect(logged().some((l) => "firstNotifyLatencyMs" in l)).toBe(false);
    expect((await incidentOf(w.incidentId)).step1NotifiedAt).toBeNull();
  });

  it("처리기가 없는 메시지 종류는 지우지 않고 둔다", async () => {
    const message = createEnvelope({
      type: "INCIDENT_CLOSED",
      idempotencyKey: `INCIDENT_CLOSED:${randomUUID()}`,
      traceId: "trace-x",
      incidentId: null,
      payload: { incidentId: randomUUID() },
    });
    pending.push(received(message));
    expect(await pollQueueOnce(setup(createFakeDispatcher()))).toEqual(["FAILED"]);
    expect(deleted).toHaveLength(0);
  });

  describe("중간발표용 발송기: 기록 + 실시간 알림", () => {
    it("발송기가 받으면 INCIDENT_UPDATED가 나가고(isNew 거짓, 이름 없음), 알림은 SENT가 된다", async () => {
      const w = await world();
      const { firstId, firstMessage } = await notify(w);
      const hub = createMemoryRedisHub();
      const published: string[] = [];
      await hub.client().subscribe(REALTIME_CHANNEL, (m) => published.push(m));
      const dispatcher = createRecordingDispatcher({
        db: env.db,
        notifyIncidentUpdated: createIncidentUpdatedNotifier({ redis: hub.client(), logger: logger() }),
        logger: logger(),
      });
      const real = createPushSendHandler({ db: env.db, dispatcher, logger: logger(), dispatchTimeoutSec: 5 });
      const received1 = received(firstMessage);

      const outcome = await processQueueMessage({ db: env.db, sqs: { delete: async () => undefined }, queue: "EMERGENCY", handler: real, logger: logger() }, received1);
      await new Promise((resolve) => setImmediate(resolve));

      expect(outcome).toBe("PROCESSED");
      expect((await rowOf(firstId)).status).toBe("SENT");
      expect(published).toHaveLength(1);
      const bus = JSON.parse(published[0]!) as { kind: string; recipientId: string; payload: Record<string, unknown> };
      expect(bus.kind).toBe("INCIDENT_UPDATED");
      expect(bus.recipientId).toBe(w.recipientId);
      expect(bus.payload).toMatchObject({ incidentId: w.incidentId, status: "NOTIFYING_1ST", step: 1, isNew: false });
      expect(published[0]).not.toContain(RECIPIENT_NAME);
    });
  });
});

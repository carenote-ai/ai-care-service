import { randomUUID } from "node:crypto";
import type { QueueMessage } from "@ai-care/contracts";
import { and, count, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { pgErrorCode } from "../db/test-db.js";
import { renderIncidentNotification } from "../incident/notification-templates.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { createLogger } from "../logger.js";
import { createChainStepGuard } from "../queue/chain-guard.js";
import { createHandlerRegistry, pollQueueOnce, type ConsumerLoopDeps } from "../queue/consumer-loop.js";
import { processQueueMessage, type MessageHandler } from "../queue/consumer.js";
import { createEnvelope } from "../queue/envelope.js";
import type { ReceivedMessage } from "../queue/sqs.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createPushToken, createRecipient, createUser } from "../queue/test-fixtures.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import { createOutboxContext } from "../queue/outbox.js";
import { createIncidentUpdatedNotifier } from "../realtime/incident-updated.js";
import { createMemoryRedisHub } from "../realtime/redis.js";
import { REALTIME_CHANNEL } from "../realtime/bus.js";
import { createFakeDispatcher, type FakeDispatcher } from "./fake-dispatcher.js";
import { createPushSendHandler, pushRetryVisibilitySec, type PushSendResult } from "./push-send-handler.js";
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
      // 토큰이 없는 보호자에게는 `PUSH_SEND`를 만들지 않으므로(F-NTF-02, #562) 보호자 발송을 보는 이 시험에서는 토큰을 등록해 둡니다.
      await createPushToken(env.db, user.id);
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
      expect(Object.keys(request).sort()).toEqual(["ackToken", "channel", "deadlineAtMs", "incidentId", "notificationId", "recipientDeviceId", "step", "target", "traceId", "type", "userId"]);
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

  it("발송 실패는 1번째 뒤 2초, 2번째 뒤 5초 쉬고 다시 받으며, 3번째도 실패하면 FAILED로 기록하고 지우지 않은 채 바로 다시 보이게 해(0초) DLQ로 넘긴다 (#106)", async () => {
    const w = await world();
    const { firstId, firstMessage } = await notify(w);
    const dispatcher = createFakeDispatcher({ shouldFail: () => true });
    const handler = createPushSendHandler({ db: env.db, dispatcher, logger: logger(), dispatchTimeoutSec: 5, sendRetryCount: config.alert.send_retry_count });
    const visibility: number[] = [];
    const deps = {
      db: env.db,
      sqs: {
        delete: async (_queue: string, handle: string) => void deleted.push(handle),
        changeVisibility: async (_queue: string, _handle: string, sec: number) => void visibility.push(sec),
      },
      queue: "EMERGENCY" as const,
      handler,
      logger: logger(),
      retryVisibilitySec: pushRetryVisibilitySec(config.alert),
    };

    for (let receiveCount = 1; receiveCount <= config.alert.send_retry_count; receiveCount += 1) {
      expect(await processQueueMessage(deps, { ...received(firstMessage), receiveCount })).toBe("FAILED");
      const row = await rowOf(firstId);
      expect(row.retryCount).toBe(receiveCount);
      expect(row.status).toBe(receiveCount < config.alert.send_retry_count ? "QUEUED" : "FAILED");
    }
    expect(visibility).toEqual([2, 5, 0]);
    expect(deleted).toHaveLength(0);
    expect(await keyCount(firstMessage.idempotencyKey)).toBe(0);
    const events = await env.db.select().from(schema.notificationEvents).where(eq(schema.notificationEvents.notificationId, firstId));
    expect(events.map((event) => event.status)).toContain("FAILED");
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

  // ── 첫 발송 커밋과 조치 저장이 겹칠 때 (#309) ─────────────────────────────
  // 첫 발송 커밋은 알림 `SENT`와 사건 `step1_notified_at`을 쓰고, 조치 저장(api `actions.service`의 `record`)은 사건을 잠근 뒤 같은 사람의 단계 알림을 `ACTED`로 바꿉니다.
  // 두 트랜잭션이 같은 두 행을 다른 순서로 잠그면 PostgreSQL이 한쪽을 교착(`40P01`)으로 끊습니다. 순서는 사건 → 알림입니다(#304).
  // shared 시험에서 api의 조치 저장을 부를 수 없어, 같은 순서(사건 `FOR UPDATE` → 알림 `UPDATE`)로 잠그는 트랜잭션을 직접 만들어 대신합니다.
  // 두 커밋이 같은 순간에 오기는 어려워서, 다른 연결이 알림 행을 잡고 있는 동안 첫 발송 커밋과 조치 트랜잭션을 차례로 기다리게 한 뒤
  // 함께 풀어 줍니다(#304 시험과 같은 방식. 같은 알림의 도착 보고가 먼저 와 있는 상황).
  describe("첫 발송 커밋과 조치 저장이 겹칠 때 (#309)", () => {
    const ROUNDS = 5;
    const failures: string[] = [];
    let dbName: string;

    beforeAll(async () => {
      dbName = (await env.tmp.pool.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name;
    });
    beforeEach(() => {
      failures.length = 0;
    });

    /** 이 시험 DB에서 행 잠금을 기다리는 연결 수 */
    const lockWaiters = async () =>
      Number((await env.tmp.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND wait_event_type = 'Lock'", [dbName])).rows[0]!.n);
    async function untilLockWaiters(n: number) {
      const deadline = Date.now() + 5_000;
      while ((await lockWaiters()) < n) {
        if (Date.now() > deadline) throw new Error(`잠금을 기다리는 연결이 ${n}개가 되지 않음`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }

    /** 조치 저장과 같은 순서로 잠그는 트랜잭션: 사건 `FOR UPDATE` → 조치한 사람의 단계 알림 `ACTED`(`markStepNotificationsActed`와 같은 조건) */
    async function actLike(w: World): Promise<void> {
      const client = await env.tmp.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT id FROM incidents WHERE id = $1 FOR UPDATE", [w.incidentId]);
        await client.query(
          "UPDATE notifications SET status = 'ACTED' WHERE incident_id = $1 AND user_id = $2 AND type = 'INCIDENT_STEP' AND status IN ('QUEUED', 'SENT', 'DELIVERED', 'READ')",
          [w.incidentId, w.first],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
    }

    /** 실제 `PUSH_SEND` 처리기로 메시지 하나를 처리합니다(발송은 트랜잭션 밖, 커밋 안에서 알림 `SENT`·이력·단계 시각). */
    function sendFirst(message: QueueMessage, acceptedAt: Date) {
      const handler = createPushSendHandler({ db: env.db, dispatcher: createFakeDispatcher({ now: () => acceptedAt }), logger: logger(), dispatchTimeoutSec: 5 });
      return processQueueMessage({ db: env.db, sqs: { delete: async () => undefined }, queue: "EMERGENCY", handler, logger: logger() }, received(message));
    }

    /** 두 쪽이 모두 성공했는지 봅니다. 아니면 무엇이 났는지 모아 시험 끝에 한꺼번에 보여 줍니다. */
    async function bothOk(name: string, round: number, send: Promise<unknown>, act: Promise<unknown>): Promise<boolean> {
      const [sendCode, actCode] = await Promise.all([pgErrorCode(send), pgErrorCode(act)]);
      const outcome = await send.catch(() => "THREW");
      if (sendCode === undefined && actCode === undefined && outcome === "PROCESSED") return true;
      failures.push(`${name} ${round}회: 발송 커밋 ${sendCode ?? String(outcome)}, 조치 ${actCode ?? "성공"}`);
      return false;
    }

    /** 다른 연결이 알림 행을 잡은 동안 첫 발송 커밋 → 조치 트랜잭션 순서로 잠금을 기다리게 한 뒤 함께 풉니다. */
    async function raceWhileHeld(w: World, notificationId: string, message: QueueMessage, acceptedAt: Date) {
      const base = await lockWaiters();
      const holder = await env.tmp.pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM notifications WHERE id = $1 FOR UPDATE", [notificationId]);
        const send = sendFirst(message, acceptedAt);
        send.catch(() => undefined);
        await untilLockWaiters(base + 1);
        const act = actLike(w);
        act.catch(() => undefined);
        await untilLockWaiters(base + 2);
        await holder.query("COMMIT");
        return { send, act };
      } finally {
        holder.release();
      }
    }

    it("알림 행이 잡혀 있는 동안 첫 발송 커밋과 사건 → 알림 순서의 트랜잭션이 함께 기다렸다가 풀려도 교착 없이 둘 다 성공한다 (반복)", async () => {
      for (let round = 1; round <= ROUNDS; round += 1) {
        const w = await world();
        const { firstId, firstMessage } = await notify(w);
        expect((await incidentOf(w.incidentId)).step1NotifiedAt).toBeNull();
        const acceptedAt = new Date(w.deviceSentAt.getTime() + 2500);
        const { send, act } = await raceWhileHeld(w, firstId, firstMessage, acceptedAt);
        if (!(await bothOk("첫 발송", round, send, act))) continue;
        // 발송 커밋이 먼저 잠금을 얻었으므로 `SENT`를 쓴 뒤 조치가 `ACTED`로 올렸습니다.
        expect((await rowOf(firstId)).status).toBe("ACTED");
        expect(await eventCount(firstId, "SENT")).toBe(1);
        expect(await keyCount(firstMessage.idempotencyKey)).toBe(1);
        expect((await incidentOf(w.incidentId)).step1NotifiedAt?.getTime()).toBe(acceptedAt.getTime());
      }
      expect(failures).toEqual([]);
    }, 60_000);

    it("사건의 단계 알림 시각이 이미 있어 사건 행을 바꾸지 않는 발송 커밋도 교착 없이 둘 다 성공하고, 처음 시각은 그대로다", async () => {
      for (let round = 1; round <= ROUNDS; round += 1) {
        const w = await world();
        const { firstId, firstMessage } = await notify(w);
        const earlier = new Date(w.deviceSentAt.getTime() + 1000);
        await env.db.update(incidents).set({ step1NotifiedAt: earlier }).where(eq(incidents.id, w.incidentId));
        const { send, act } = await raceWhileHeld(w, firstId, firstMessage, new Date(w.deviceSentAt.getTime() + 2500));
        if (!(await bothOk("시각 있음", round, send, act))) continue;
        expect((await rowOf(firstId)).status).toBe("ACTED");
        expect((await incidentOf(w.incidentId)).step1NotifiedAt?.getTime()).toBe(earlier.getTime());
      }
      expect(failures).toEqual([]);
    }, 60_000);

    // 두 트랜잭션을 그냥 함께 띄우므로 어느 쪽이 먼저 알림을 읽을지는 정해지지 않습니다(#718).
    // - 발송 처리기가 먼저 읽으면(`QUEUED`) 발송하고, 커밋에서 `SENT` 이력과 단계 알림 시각을 씁니다. 조치는 알림을 `ACTED`로 올립니다.
    // - 조치가 먼저 커밋되면 발송 처리기는 알림을 `ACTED`로 읽고 보내지 않습니다(`ALREADY_SENT`, F-NTF-02 6번).
    //   보내지 않았으므로 `SENT` 이력도 단계 알림 시각(7장 "단계별 알림 발송 시각")도 남기지 않습니다.
    // 이 시험이 보는 것은 교착 없이 둘 다 성공하는지입니다. 결과 상태는 실제로 일어난 순서에 맞춰 확인합니다.
    it("첫 발송 커밋과 사건 → 알림 순서의 트랜잭션을 동시에 여러 번 실행해도 둘 다 성공한다", async () => {
      for (let round = 1; round <= 20; round += 1) {
        const w = await world();
        const { firstId, firstMessage } = await notify(w);
        const acceptedAt = new Date(w.deviceSentAt.getTime() + 2500);
        const send = sendFirst(firstMessage, acceptedAt);
        const act = actLike(w);
        if (!(await bothOk("동시", round, send, act))) continue;
        expect((await rowOf(firstId)).status).toBe("ACTED");
        expect(await keyCount(firstMessage.idempotencyKey)).toBe(1);
        const skipped = logged().filter((l) => l.msg === "이미 발송된 알림이라 다시 보내지 않음" && l.notificationId === firstId).length;
        const step1NotifiedAt = (await incidentOf(w.incidentId)).step1NotifiedAt;
        if (skipped === 0) {
          // 발송 처리기가 먼저 읽음: 보냈고 단계 알림 시각이 남아야 합니다.
          expect(await eventCount(firstId, "SENT")).toBe(1);
          expect(step1NotifiedAt?.getTime()).toBe(acceptedAt.getTime());
        } else {
          // 조치가 먼저 커밋됨: 보내지 않았고 아무것도 남기지 않아야 합니다.
          expect(skipped).toBe(1);
          expect(await eventCount(firstId, "SENT")).toBe(0);
          expect(step1NotifiedAt).toBeNull();
        }
      }
      expect(failures).toEqual([]);
    }, 60_000);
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

describe.skipIf(!TEST_DB_URL)("보고서 큐의 일반 채널 PUSH_SEND (#98)", () => {
  let env: QueueTestEnv;
  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });

  it("일반 알림 요청 함수가 만든 메시지를 보고서 큐에서 일반 채널로 보내고 SENT를 남긴다", async () => {
    const { user } = await createUser(env.db);
    await createPushToken(env.db, user.id);
    const { notificationId } = await env.db.transaction((tx) =>
      requestGeneralNotification(createOutboxContext(tx), { userId: user.id, type: "ACCOUNT_APPROVED", reference: null, traceId: "trace-general" }),
    );
    const [row] = await env.db.select().from(schema.outboxMessages).where(eq(schema.outboxMessages.queue, "REPORT"));
    const dispatcher = createFakeDispatcher();
    const logger = createLogger({ service: "test", write: () => undefined });
    const handler = createPushSendHandler({ db: env.db, dispatcher, logger, dispatchTimeoutSec: config.alert.fcm_timeout_sec });
    const outcome = await processQueueMessage(
      { db: env.db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger },
      { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(row!.envelope), receiveCount: 1 },
    );
    expect(outcome).toBe("PROCESSED");
    expect(dispatcher.requests).toEqual([expect.objectContaining({ notificationId, channel: "GENERAL", step: null })]);
    const [saved] = await env.db.select().from(notifications).where(eq(notifications.id, notificationId));
    expect(saved?.status).toBe("SENT");
  });
});

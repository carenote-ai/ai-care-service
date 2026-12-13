import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { createLogger } from "../logger.js";
import { createHandlerRegistry, pollQueueOnce } from "../queue/consumer-loop.js";
import type { ReceivedMessage } from "../queue/sqs.js";
import { setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createPushToken, createRecipient, createUser } from "../queue/test-fixtures.js";
import { createFakeDispatcher } from "./fake-dispatcher.js";
import { requestNoResponseNotifications } from "./no-response.js";
import { createPushSendHandler } from "./push-send-handler.js";

// 보호자 "담당자 무응답"(`INCIDENT_NO_RESPONSE`) 알림 함수 (#102 할 일 6번). 호출은 #104의 119 전환 공통 함수가 합니다.

const { guardians, notifications, outboxMessages, recipients } = schema;
const RECIPIENT_NAME = "테스트 대상자";

describe.skipIf(!TEST_DB_URL)("보호자 담당자 무응답 알림 (#102)", () => {
  let env: QueueTestEnv;
  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });

  async function world(options: { linked?: number; unlinked?: number; isGuardianAlertEnabled?: boolean } = {}) {
    const { agency } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    if (options.isGuardianAlertEnabled === false) {
      await env.db.update(recipients).set({ isGuardianAlertEnabled: false }).where(eq(recipients.id, recipient.id));
    }
    const incident = await createIncident(env.db, recipient.id, "ESCALATED_119");
    const linked: string[] = [];
    const add = async (isLinked: boolean) => {
      const { user } = await createUser(env.db);
      await env.db.insert(guardians).values({
        recipientId: recipient.id,
        userId: user.id,
        relationship: "자녀",
        linkedAt: new Date(),
        unlinkedAt: isLinked ? null : new Date(),
      });
      if (isLinked) {
        // 토큰이 없는 보호자에게는 `PUSH_SEND`를 만들지 않으므로(F-NTF-02, #562) 보호자 발송을 보는 이 시험에서는 토큰을 등록해 둡니다.
        await createPushToken(env.db, user.id);
        linked.push(user.id);
      }
    };
    for (let i = 0; i < (options.linked ?? 0); i += 1) {
      await add(true);
    }
    for (let i = 0; i < (options.unlinked ?? 0); i += 1) {
      await add(false);
    }
    return { incident, linked };
  }

  const incidentNotifications = (incidentId: string) => env.db.select().from(notifications).where(eq(notifications.incidentId, incidentId));

  it("연결된 보호자 전원에게 긴급 채널 알림 행과 PUSH_SEND(target GUARDIAN, step 없음)를 만든다. 연결이 끊긴 보호자는 뺀다", async () => {
    const { incident, linked } = await world({ linked: 2, unlinked: 1 });

    const result = await env.outbox.transaction((ctx) => requestNoResponseNotifications(ctx, { incidentId: incident.id }));

    expect(result.notificationIds).toHaveLength(2);
    const rows = await incidentNotifications(incident.id);
    expect(rows.map((r) => r.userId).sort()).toEqual([...linked].sort());
    for (const row of rows) {
      expect(row).toMatchObject({ type: "INCIDENT_NO_RESPONSE", channel: "EMERGENCY", step: null, status: "QUEUED" });
      expect(row.title).toBe(`[확인 필요] ${RECIPIENT_NAME} 님`);
      expect(row.body).toBe("담당자가 응답하지 않습니다. 직접 확인하거나 119에 신고해 주세요.");
    }
    const outbox = await env.db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "PUSH_SEND"));
    const mine = outbox.filter((o) => result.notificationIds.includes((o.envelope as { payload: { notificationId: string } }).payload.notificationId));
    expect(mine).toHaveLength(2);
    for (const row of mine) {
      expect(row.queue).toBe("EMERGENCY");
      expect((row.envelope as { payload: Record<string, unknown> }).payload).toMatchObject({ step: null, target: "GUARDIAN" });
      expect(JSON.stringify(row.envelope)).not.toContain(RECIPIENT_NAME); // 이름은 알림 행에만 있다
    }
  });

  it("공유 알림이 꺼진 대상자의 사건에는 만들지 않는다", async () => {
    const { incident } = await world({ linked: 2, isGuardianAlertEnabled: false });
    const result = await env.outbox.transaction((ctx) => requestNoResponseNotifications(ctx, { incidentId: incident.id }));
    expect(result.notificationIds).toEqual([]);
    expect(await incidentNotifications(incident.id)).toHaveLength(0);
  });

  it("보호자가 없으면 아무것도 만들지 않는다", async () => {
    const { incident } = await world();
    const result = await env.outbox.transaction((ctx) => requestNoResponseNotifications(ctx, { incidentId: incident.id }));
    expect(result.notificationIds).toEqual([]);
  });

  it("같은 사건에서 다시 불려도 보호자에게는 한 번만 보낸다", async () => {
    const { incident } = await world({ linked: 2 });
    await env.outbox.transaction((ctx) => requestNoResponseNotifications(ctx, { incidentId: incident.id }));
    const again = await env.outbox.transaction((ctx) => requestNoResponseNotifications(ctx, { incidentId: incident.id }));
    expect(again.notificationIds).toEqual([]);
    expect(await incidentNotifications(incident.id)).toHaveLength(2);
  });

  it("두 곳이 같은 사건으로 동시에 불러도 보호자에게는 한 번만 보낸다(뒤 호출은 앞 트랜잭션이 끝날 때까지 기다림)", async () => {
    const { incident } = await world({ linked: 1 });
    let releaseFirst!: () => void;
    const firstMayCommit = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markFirstCalled!: () => void;
    const firstCalled = new Promise<void>((resolve) => {
      markFirstCalled = resolve;
    });
    const first = env.outbox.transaction(async (ctx) => {
      const out = await requestNoResponseNotifications(ctx, { incidentId: incident.id });
      markFirstCalled();
      await firstMayCommit;
      return out;
    });
    await firstCalled;
    // 앞 트랜잭션이 커밋하기 전에 두 번째 호출을 시작한다
    const second = env.outbox.transaction((ctx) => requestNoResponseNotifications(ctx, { incidentId: incident.id }));
    const isSecondWaiting = await Promise.race([second.then(() => false), new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 300))]);
    releaseFirst();
    const [firstOut, secondOut] = await Promise.all([first, second]);

    expect(isSecondWaiting).toBe(true);
    expect(firstOut.notificationIds).toHaveLength(1);
    expect(secondOut.notificationIds).toEqual([]);
    expect(await incidentNotifications(incident.id)).toHaveLength(1);
  });

  it("트랜잭션이 되돌려지면 알림도 아웃박스도 남지 않는다", async () => {
    const { incident } = await world({ linked: 1 });
    await expect(
      env.outbox.transaction(async (ctx) => {
        await requestNoResponseNotifications(ctx, { incidentId: incident.id });
        throw new Error("되돌림");
      }),
    ).rejects.toThrow("되돌림");
    expect(await incidentNotifications(incident.id)).toHaveLength(0);
  });

  it("긴급 워커가 처리하면 보호자 알림이 SENT가 되고, 119 전환 사건이어도 보낸다(보호자 알림은 서브 흐름)", async () => {
    const { incident, linked } = await world({ linked: 1 });
    const { notificationIds } = await env.outbox.transaction((ctx) => requestNoResponseNotifications(ctx, { incidentId: incident.id }));
    const result = await env.tmp.pool.query<{ envelope: unknown }>("SELECT envelope FROM outbox_messages WHERE envelope->'payload'->>'notificationId' = $1", [notificationIds[0]]);
    const message: ReceivedMessage = { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(result.rows[0]!.envelope), receiveCount: 1 };
    const dispatcher = createFakeDispatcher();
    const logger = createLogger({ service: "test", write: () => undefined });

    const outcomes = await pollQueueOnce({
      db: env.db,
      sqs: { receive: async () => [message], delete: async () => undefined },
      queue: "EMERGENCY",
      logger,
      handler: createHandlerRegistry({ PUSH_SEND: createPushSendHandler({ db: env.db, dispatcher, logger, dispatchTimeoutSec: 5 }) }),
    });

    expect(outcomes).toEqual(["PROCESSED"]);
    expect(dispatcher.accepted[0]).toMatchObject({ type: "INCIDENT_NO_RESPONSE", target: "GUARDIAN", step: null, userId: linked[0] });
    const [row] = await env.db.select().from(notifications).where(and(eq(notifications.id, notificationIds[0]!), isNull(notifications.step)));
    expect(row?.status).toBe("SENT");
  });
});

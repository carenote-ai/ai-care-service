import { randomUUID } from "node:crypto";
import { idempotencyKey, type QueueMessage } from "@ai-care/contracts";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { renderIncidentNotification } from "../incident/notification-templates.js";
import { createLogger } from "../logger.js";
import { createEnvelope } from "../queue/envelope.js";
import { setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createRecipient, createUser } from "../queue/test-fixtures.js";
import { hashAckToken, openAckToken } from "./ack-token.js";
import { createFakeDispatcher } from "./fake-dispatcher.js";
import { createPushSendHandler } from "./push-send-handler.js";

// 이슈 #126 할 일 1번: 알림마다 `ackToken`을 만들어 해시만 저장하고 푸시 데이터 자리(발송기 요청)에 싣는다.
// `TEST_DB_URL`이 있을 때만 돕니다.

const { notifications } = schema;
const SECRET = "test-only-secret-for-ack-token-0123456789";

describe.skipIf(!TEST_DB_URL)("푸시에 싣는 ackToken (#126)", () => {
  let env: QueueTestEnv;
  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });

  const envelopeOf = async (notificationId: string): Promise<QueueMessage> =>
    (await env.tmp.pool.query<{ envelope: QueueMessage }>("SELECT envelope FROM outbox_messages WHERE envelope->'payload'->>'notificationId' = $1", [notificationId])).rows[0]!.envelope;
  const rowOf = async (id: string) => (await env.db.select().from(notifications).where(eq(notifications.id, id)))[0]!;

  async function stepNotification() {
    const { agency, user } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    const incident = await createIncident(env.db, recipient.id, "NOTIFYING_1ST");
    const { notificationId } = await env.outbox.transaction((ctx) =>
      requestIncidentNotification(ctx, {
        incidentId: incident.id,
        userId: user.id,
        type: "INCIDENT_STEP",
        step: 1,
        target: "ASSIGNEE",
        ...renderIncidentNotification("STEP_FALL", { recipientName: "테스트 대상자", cameraLabel: "안방", at: new Date() }),
        traceId: `trace-${randomUUID()}`,
      }),
    );
    return { notificationId, userId: user.id };
  }

  it("발송 전에 해시만 저장하고, 발송기 요청에 그 알림의 ackToken을 싣는다", async () => {
    const { notificationId } = await stepNotification();
    expect((await rowOf(notificationId)).ackTokenHash).toBeNull();
    const dispatcher = createFakeDispatcher();
    const handler = createPushSendHandler({ db: env.db, dispatcher, logger: createLogger({ service: "test", write: () => undefined }), dispatchTimeoutSec: 5, ackTokenSecret: SECRET });

    await handler.execute(await envelopeOf(notificationId));

    const request = dispatcher.accepted[0]!;
    expect(request.ackToken).not.toBeNull();
    expect(openAckToken(SECRET, request.ackToken!)).toEqual({ ok: true, notificationId });
    const stored = (await rowOf(notificationId)).ackTokenHash;
    expect(stored).toBe(hashAckToken(request.ackToken!));
    expect(stored).not.toContain(request.ackToken!);
  });

  it("같은 알림을 다시 처리해도 같은 토큰이고 저장된 해시는 그대로다 (워커 재처리)", async () => {
    const { notificationId } = await stepNotification();
    const dispatcher = createFakeDispatcher();
    const handler = createPushSendHandler({ db: env.db, dispatcher, logger: createLogger({ service: "test", write: () => undefined }), dispatchTimeoutSec: 5, ackTokenSecret: SECRET });
    const message = await envelopeOf(notificationId);
    await handler.execute(message);
    const first = (await rowOf(notificationId)).ackTokenHash;
    await handler.execute(message);
    expect(dispatcher.requests.map((r) => r.ackToken)).toHaveLength(2);
    expect(dispatcher.requests[0]!.ackToken).toBe(dispatcher.requests[1]!.ackToken);
    expect((await rowOf(notificationId)).ackTokenHash).toBe(first);
  });

  it("발송이 실패해도 앱이 받았을 수 있으므로 해시는 이미 저장돼 있다", async () => {
    const { notificationId } = await stepNotification();
    const dispatcher = createFakeDispatcher({ shouldFail: () => true });
    const handler = createPushSendHandler({ db: env.db, dispatcher, logger: createLogger({ service: "test", write: () => undefined }), dispatchTimeoutSec: 5, ackTokenSecret: SECRET });
    await expect(handler.execute(await envelopeOf(notificationId))).rejects.toThrow();
    expect((await rowOf(notificationId)).ackTokenHash).toBe(hashAckToken(dispatcher.requests[0]!.ackToken!));
  });

  it("일반 알림에도 싣는다", async () => {
    const { user } = await createUser(env.db);
    const { notificationId } = await env.outbox.transaction((ctx) => requestGeneralNotification(ctx, { userId: user.id, type: "ACCOUNT_APPROVED", reference: null, traceId: "t" }));
    // 푸시 토큰이 없는 사용자는 `PUSH_SEND`가 만들어지지 않으므로 메시지를 직접 만든다.
    const dispatcher = createFakeDispatcher();
    const handler = createPushSendHandler({ db: env.db, dispatcher, logger: createLogger({ service: "test", write: () => undefined }), dispatchTimeoutSec: 5, ackTokenSecret: SECRET });
    await handler.execute(
      createEnvelope({
        type: "PUSH_SEND",
        idempotencyKey: idempotencyKey.pushSend(notificationId),
        traceId: "t",
        incidentId: null,
        payload: { notificationId, step: null, target: "GENERAL" },
      }),
    );
    expect(openAckToken(SECRET, dispatcher.accepted[0]!.ackToken!)).toEqual({ ok: true, notificationId });
  });

  it("서명 키가 없으면 토큰 없이 보내고 해시도 저장하지 않는다", async () => {
    const { notificationId } = await stepNotification();
    const dispatcher = createFakeDispatcher();
    const handler = createPushSendHandler({ db: env.db, dispatcher, logger: createLogger({ service: "test", write: () => undefined }), dispatchTimeoutSec: 5 });
    await handler.execute(await envelopeOf(notificationId));
    expect(dispatcher.accepted[0]!.ackToken).toBeNull();
    expect((await rowOf(notificationId)).ackTokenHash).toBeNull();
  });
});

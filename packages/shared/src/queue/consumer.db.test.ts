import { idempotencyKey, type QueueMessage } from "@ai-care/contracts";
import { randomUUID } from "node:crypto";
import { count, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { notifications, processedMessages } from "../db/schema/index.js";
import { createChainStepGuard } from "./chain-guard.js";
import { processQueueMessage, type MessageHandler, type ProcessDeps } from "./consumer.js";
import { createEnvelope } from "./envelope.js";
import { requestGeneralNotification } from "./general-notification.js";
import { createLogger } from "../logger.js";
import { setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "./test-env.js";
import { createIncident, createPushToken, createRecipient, createUser } from "./test-fixtures.js";
import type { ReceivedMessage } from "./sqs.js";

// 처리 순서 ① 외부 호출 ② `SENT`와 중복 방지 키 한 트랜잭션 ③ 삭제 (명세 F-NTF-01 6~9번).
// FCM 대신 시험용 처리기를 씁니다. 실제 발송은 #98에서 확인합니다.

const received = (message: unknown): ReceivedMessage => ({
  sqsMessageId: randomUUID(),
  receiptHandle: `handle-${randomUUID()}`,
  body: typeof message === "string" ? message : JSON.stringify(message),
  receiveCount: 1,
});

describe.skipIf(!TEST_DB_URL)("메시지 처리 순서와 중복 방지 키", () => {
  let env: QueueTestEnv;
  let events: string[];
  let deletes: string[];

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(() => {
    events = [];
    deletes = [];
    env.fake.mode = "ok";
  });

  const logger = createLogger({ service: "test", write: () => undefined });
  const deps = <R>(handler: MessageHandler<R>, extra: Partial<ProcessDeps<R>> = {}): ProcessDeps<R> => ({
    db: env.db,
    sqs: {
      delete: async (queue, handle) => {
        events.push("delete");
        deletes.push(handle);
        await env.gateway.delete(queue, handle);
      },
    },
    queue: "REPORT",
    handler,
    logger,
    ...extra,
  });

  /** 시험용 처리기: ① 외부 호출을 기록하고, ②에서 알림을 `SENT`로 바꿉니다. */
  function sendHandler(options: { failExecute?: () => boolean; failCommit?: () => boolean } = {}): MessageHandler<null> {
    return {
      async execute() {
        events.push("execute");
        if (options.failExecute?.()) {
          throw new Error("FCM 실패");
        }
        return null;
      },
      async commit(tx, message) {
        if (message.type !== "PUSH_SEND") {
          return;
        }
        events.push("commit");
        await tx.update(notifications).set({ status: "SENT" }).where(eq(notifications.id, message.payload.notificationId));
        if (options.failCommit?.()) {
          throw new Error("워커가 멈춤");
        }
      },
    };
  }

  /** 일반 알림 하나와 그 `PUSH_SEND` 메시지를 만듭니다. */
  async function pendingPush() {
    const { user } = await createUser(env.db);
    await createPushToken(env.db, user.id);
    const result = await env.outbox.transaction((ctx) =>
      requestGeneralNotification(ctx, { userId: user.id, type: "ACCOUNT_APPROVED", reference: null, traceId: `trace-${randomUUID()}` }),
    );
    const [row] = await env.tmp.pool.query<{ envelope: QueueMessage }>("SELECT envelope FROM outbox_messages WHERE envelope->'payload'->>'notificationId' = $1", [
      result.notificationId,
    ]).then((r) => r.rows);
    return { notificationId: result.notificationId, message: row!.envelope };
  }
  const statusOf = async (id: string) => (await env.db.select({ status: notifications.status }).from(notifications).where(eq(notifications.id, id)))[0]?.status;
  const keyCount = async (key: string) =>
    (await env.db.select({ n: count() }).from(processedMessages).where(eq(processedMessages.idempotencyKey, key)))[0]?.n ?? 0;

  it("① 외부 호출 ② `SENT`와 중복 방지 키 저장 ③ 삭제 순서로 처리한다", async () => {
    const { notificationId, message } = await pendingPush();
    const outcome = await processQueueMessage(deps(sendHandler()), received(message));

    expect(outcome).toBe("PROCESSED");
    expect(events).toEqual(["execute", "commit", "delete"]);
    expect(await statusOf(notificationId)).toBe("SENT");
    expect(await keyCount(message.idempotencyKey)).toBe(1);
    const [key] = await env.db.select().from(processedMessages).where(eq(processedMessages.idempotencyKey, message.idempotencyKey));
    expect(key?.messageType).toBe("PUSH_SEND");
    expect(message.idempotencyKey).toBe(idempotencyKey.pushSend(notificationId));
  });

  it("①과 ② 사이에 워커가 멈췄다 켜져도 중복 방지 키로 세 번째 처리가 막히고, 알림과 키는 한 번만 저장된다", async () => {
    const { notificationId, message } = await pendingPush();
    let crash = true;
    const handler = sendHandler({ failCommit: () => crash });

    // 첫 처리: FCM이 받은 직후(①) ②에서 워커가 멈춘다
    await expect(processQueueMessage(deps(handler), received(message))).rejects.toThrow("워커가 멈춤");
    expect(await statusOf(notificationId)).toBe("QUEUED"); // `SENT`와 키 중 하나만 저장되는 경우가 없다
    expect(await keyCount(message.idempotencyKey)).toBe(0);
    expect(deletes).toHaveLength(0);

    // 워커가 다시 켜지고 같은 메시지가 다시 보인다. 같은 푸시가 한 번 더 갈 수 있고(앱이 같은 알림 ID를 한 번만 표시), 이번에는 끝까지 간다
    crash = false;
    expect(await processQueueMessage(deps(handler), received(message))).toBe("PROCESSED");
    expect(events.filter((e) => e === "execute")).toHaveLength(2);
    expect(await statusOf(notificationId)).toBe("SENT");
    expect(await keyCount(message.idempotencyKey)).toBe(1);

    // 같은 메시지가 또 오면 외부 호출 없이 막고 지운다
    events.length = 0;
    expect(await processQueueMessage(deps(handler), received(message))).toBe("DUPLICATE");
    expect(events).toEqual(["delete"]);
  });

  it("같은 메시지를 두 곳이 동시에 처리해도 키와 `SENT` 기록은 한 번만 저장된다", async () => {
    const { notificationId, message } = await pendingPush();
    const handler = sendHandler();
    const outcomes = await Promise.all([
      processQueueMessage(deps(handler), received(message)),
      processQueueMessage(deps(handler), received(message)),
    ]);
    expect([...outcomes].sort()).toEqual(["DUPLICATE", "PROCESSED"]);
    expect(await keyCount(message.idempotencyKey)).toBe(1);
    expect(events.filter((e) => e === "commit")).toHaveLength(1);
    expect(await statusOf(notificationId)).toBe("SENT");
  });

  it("발송에 실패하면 중복 방지 키를 기록하지 않고 메시지를 지우지 않는다", async () => {
    const { notificationId, message } = await pendingPush();
    const outcome = await processQueueMessage(deps(sendHandler({ failExecute: () => true })), received(message));

    expect(outcome).toBe("FAILED");
    expect(await keyCount(message.idempotencyKey)).toBe(0);
    expect(await statusOf(notificationId)).toBe("QUEUED");
    expect(deletes).toHaveLength(0);
    expect(events).toEqual(["execute"]);
  });

  it("처리 전에 키를 확인하므로, 실패했던 메시지는 다시 받으면 처음부터 처리한다", async () => {
    const { message } = await pendingPush();
    let fail = true;
    const handler = sendHandler({ failExecute: () => fail });
    expect(await processQueueMessage(deps(handler), received(message))).toBe("FAILED");
    fail = false;
    expect(await processQueueMessage(deps(handler), received(message))).toBe("PROCESSED");
    expect(await keyCount(message.idempotencyKey)).toBe(1);
  });

  describe("체인 단계 발송은 보내기 전에 사건 상태를 본다 (F-NTF-01 11번)", () => {
    const stepPush = (incidentId: string | null, step: 1 | 2 | null) =>
      createEnvelope({
        type: "PUSH_SEND",
        idempotencyKey: idempotencyKey.pushSend(randomUUID()),
        traceId: "trace-step",
        incidentId,
        payload: { notificationId: randomUUID(), step, target: "ASSIGNEE" },
      });

    async function incidentIn(status: "NOTIFYING_1ST" | "RECOVERY_PENDING" | "RESOLVED" | "DISMISSED") {
      const { agency } = await createUser(env.db);
      const recipient = await createRecipient(env.db, agency.id);
      return createIncident(env.db, recipient.id, status);
    }

    it("사건이 끝났으면 보내지 않고 메시지를 지운다", async () => {
      for (const status of ["RESOLVED", "DISMISSED"] as const) {
        events.length = 0;
        const incident = await incidentIn(status);
        const message = stepPush(incident.id, 1);
        const outcome = await processQueueMessage(deps(sendHandler(), { shouldProcess: createChainStepGuard(env.db) }), received(message));
        expect(outcome).toBe("SKIPPED");
        expect(events).toEqual(["delete"]); // ① 외부 호출 없음
        expect(await keyCount(message.idempotencyKey)).toBe(0);
      }
    });

    it("진행 중이면 늦게 처리됐어도 보낸다", async () => {
      for (const status of ["NOTIFYING_1ST", "RECOVERY_PENDING"] as const) {
        events.length = 0;
        const incident = await incidentIn(status);
        const message = stepPush(incident.id, 2);
        const outcome = await processQueueMessage(deps(sendHandler(), { shouldProcess: createChainStepGuard(env.db) }), received(message));
        expect(outcome).toBe("PROCESSED");
        expect(events).toContain("execute");
      }
    });

    it("`step`이 없는 발송은 사건 상태를 보지 않는다", async () => {
      const incident = await incidentIn("RESOLVED");
      const message = stepPush(incident.id, null);
      const outcome = await processQueueMessage(deps(sendHandler(), { shouldProcess: createChainStepGuard(env.db) }), received(message));
      expect(outcome).toBe("PROCESSED");
    });
  });

  describe("옛 형식과 새 형식 (회의1202 14번)", () => {
    it("모르는 필드가 있어도 읽고, 그 필드는 건드리지 않는다", async () => {
      const { message } = await pendingPush();
      const extended = { ...message, newEnvelopeField: "x", payload: { ...message.payload, newPayloadField: 1 } };
      const seen: QueueMessage[] = [];
      const handler: MessageHandler<null> = {
        execute: async (m) => {
          seen.push(m);
          return null;
        },
        commit: async () => undefined,
      };
      expect(await processQueueMessage(deps(handler), received(extended))).toBe("PROCESSED");
      expect(seen[0]).toMatchObject({ newEnvelopeField: "x", payload: { newPayloadField: 1 } });
    });

    it("모르는 종류나 버전은 처리하지도 지우지도 않고 운영에 알릴 자리를 부른다", async () => {
      const { message } = await pendingPush();
      const onUnknown = vi.fn();
      for (const body of [{ ...message, type: "SOMETHING_NEW" }, { ...message, version: message.version + 1 }, "not json"]) {
        const outcome = await processQueueMessage(deps(sendHandler(), { onUnknown }), received(body));
        expect(outcome).toBe("UNKNOWN");
      }
      expect(onUnknown).toHaveBeenCalledTimes(3);
      expect(deletes).toHaveLength(0);
      expect(events).toEqual([]);
      expect(await keyCount(message.idempotencyKey)).toBe(0);
    });
  });
});

import { idempotencyKey } from "@ai-care/contracts";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { jobRuns, notifications, outboxMessages } from "../db/schema/index.js";
import { createEnvelope, OutboxInputError } from "./envelope.js";
import { requestGeneralNotification } from "./general-notification.js";
import { config, setupQueueTestEnv, TEST_DB_URL, urls, type QueueTestEnv } from "./test-env.js";
import { createPushToken, createRecipient, createUser } from "./test-fixtures.js";

// 완료 조건(#85)을 실제 PostgreSQL과 가짜 SQS 서버로 확인합니다. 방법은 packages/shared/db/README.md.

function testMessage() {
  const incidentId = randomUUID();
  return createEnvelope({
    type: "INCIDENT_CLOSED", // 시험용 메시지 종류. 실제 사건 알림은 #100·#98에서 확인합니다.
    idempotencyKey: idempotencyKey.incidentClosed(incidentId),
    traceId: `trace-${randomUUID()}`,
    payload: { incidentId },
  });
}

describe.skipIf(!TEST_DB_URL)("아웃박스 (명세 F-NTF-01)", () => {
  let env: QueueTestEnv;

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(async () => {
    env.fake.mode = "ok";
    env.fake.latencyMs = 0;
    env.fake.calls.length = 0;
    await env.tmp.pool.query("DELETE FROM outbox_messages");
  });

  /** 만든 지 재발송 기준을 넘긴 것으로 만듭니다. 시간은 DB 시각 기준입니다. */
  async function ageRows(): Promise<void> {
    await env.tmp.pool.query(
      "UPDATE outbox_messages SET created_at = now() - ($1::double precision * interval '1 second') WHERE published_at IS NULL",
      [config.outbox.republish_after_sec + 1],
    );
  }
  const rows = () => env.db.select().from(outboxMessages);
  const saveState = async (ctxTx: Parameters<Parameters<QueueTestEnv["outbox"]["transaction"]>[0]>[0]["tx"]) => {
    // 시험용 "상태 변경". 일 기록 표에 행 하나를 넣습니다.
    await ctxTx.insert(jobRuns).values({ jobName: `state-${randomUUID()}`, runDate: "2026-12-07", startedAt: new Date() });
  };

  describe("저장과 발행", () => {
    it("상태 변경과 아웃박스 행을 한 트랜잭션으로 저장하고, 커밋 직후 보내면 보냄으로 표시한다", async () => {
      const message = testMessage();
      await env.outbox.transaction(async (ctx) => {
        await saveState(ctx.tx);
        await ctx.enqueue({ queue: "EMERGENCY", message });
      });

      const [row] = await rows();
      expect(row?.publishedAt).not.toBeNull();
      expect(row?.publishAttempts).toBe(1);
      expect(row?.messageType).toBe("INCIDENT_CLOSED");
      expect(env.fake.sentBodies()).toEqual([JSON.stringify(row?.envelope)]);
      const sent = env.fake.calls.find((c) => c.action === "SendMessage");
      expect(sent?.input.QueueUrl).toBe(urls.EMERGENCY);
      expect(JSON.parse(env.fake.sentBodies()[0] as string)).toMatchObject({ messageId: message.messageId, type: "INCIDENT_CLOSED" });
    });

    it("트랜잭션이 되돌려지면 아웃박스 행도 없고 보내지도 않는다", async () => {
      const before = (await env.db.select().from(jobRuns)).length;
      await expect(
        env.outbox.transaction(async (ctx) => {
          await saveState(ctx.tx);
          await ctx.enqueue({ queue: "EMERGENCY", message: testMessage() });
          throw new Error("상태 변경 실패");
        }),
      ).rejects.toThrow("상태 변경 실패");
      expect(await rows()).toHaveLength(0);
      expect((await env.db.select().from(jobRuns)).length).toBe(before);
      expect(env.fake.sendCount()).toBe(0);
    });

    it("긴급 큐에 LLM 작업을 넣으려 하면 저장하지 않는다", async () => {
      const message = createEnvelope({
        type: "REPORT_DELIVER",
        idempotencyKey: idempotencyKey.reportDeliver(randomUUID(), 1),
        traceId: "t",
        payload: { reportId: randomUUID() },
      });
      await expect(env.outbox.transaction((ctx) => ctx.enqueue({ queue: "EMERGENCY", message }))).rejects.toThrow(OutboxInputError);
      expect(await rows()).toHaveLength(0);
    });
  });

  describe("SQS가 멈췄을 때", () => {
    it("SQS를 꺼 둔 채 저장하고 켜면 그 메시지가 발행된다", async () => {
      env.fake.mode = "error";
      const message = testMessage();
      await env.outbox.transaction(async (ctx) => {
        await saveState(ctx.tx);
        await ctx.enqueue({ queue: "EMERGENCY", message });
      });
      const [saved] = await rows();
      expect(saved?.publishedAt).toBeNull();
      expect(saved?.publishAttempts).toBe(1);
      expect(saved?.lastError).toBeTruthy();
      expect(saved?.envelope).toMatchObject({ messageId: message.messageId }); // 원본이 DB에 남아 사라지지 않는다

      env.fake.mode = "ok";
      await ageRows();
      expect(await env.outbox.republishDue()).toEqual({ attempted: 1, published: 1 });
      const [after] = await rows();
      expect(after?.publishedAt).not.toBeNull();
      expect(after?.lastError).toBeNull();
      expect(env.fake.sentBodies().filter((body) => body.includes(message.messageId))).toHaveLength(2); // 실패 한 번 + 성공 한 번
      expect(await env.outbox.republishDue()).toEqual({ attempted: 0, published: 0 }); // 보낸 행은 다시 집지 않는다
    });

    it("만든 지 재발송 기준이 안 된 행은 재발송이 집지 않고, 넘은 행만 집는다", async () => {
      env.fake.mode = "error";
      await env.outbox.transaction((ctx) => ctx.enqueue({ queue: "EMERGENCY", message: testMessage() }));
      await ageRows();
      await env.outbox.transaction((ctx) => ctx.enqueue({ queue: "EMERGENCY", message: testMessage() })); // 방금 만든 행
      env.fake.mode = "ok";
      env.fake.calls.length = 0;

      expect(await env.outbox.republishDue()).toEqual({ attempted: 1, published: 1 });
      expect(env.fake.sendCount()).toBe(1);
      const left = (await rows()).filter((row) => row.publishedAt === null);
      expect(left).toHaveLength(1);
    });

    it("발행이 제한시간 안에 응답하지 않으면 실패로 남고, 재발송이 기준 시간 뒤에 그 행을 한 번만 다시 보낸다", async () => {
      env.fake.mode = "hang";
      const started = Date.now();
      const message = testMessage();
      await env.outbox.transaction((ctx) => ctx.enqueue({ queue: "EMERGENCY", message }));
      const elapsedMs = Date.now() - started;
      expect(elapsedMs).toBeGreaterThanOrEqual(config.outbox.publish_timeout_sec * 1000 - 100);

      const [failed] = await rows();
      expect(failed?.publishedAt).toBeNull();
      expect(failed?.lastError).toBe("PUBLISH_TIMEOUT");
      expect(failed?.publishAttempts).toBe(1);

      // 재발송 기준(만든 지 N초)이 지나기 전에는 집지 않는다
      expect((await env.outbox.republishDue()).attempted).toBe(0);

      env.fake.mode = "ok";
      const before = env.fake.sendCount();
      await vi.waitFor(
        async () => {
          expect((await env.outbox.republishDue()).published).toBe(1);
        },
        { timeout: config.outbox.republish_after_sec * 1000 + 3000, interval: 200 },
      );
      expect(env.fake.sendCount() - before).toBe(1);

      const [after] = await rows();
      const { rows: age } = await env.tmp.pool.query<{ sec: number }>(
        "SELECT extract(epoch FROM (published_at - created_at))::float AS sec FROM outbox_messages WHERE id = $1",
        [after?.id],
      );
      expect(age[0]?.sec).toBeGreaterThanOrEqual(config.outbox.republish_after_sec);
      expect(await env.outbox.republishDue()).toEqual({ attempted: 0, published: 0 });
    }, 30_000);
  });

  describe("API 없이 다른 프로그램이 다시 보낸다", () => {
    it("API가 멈춘 채 긴급 워커와 DLQ 처리기가 각자 돌리는 재발송이 남은 메시지를 긴급 큐에 넣는다", async () => {
      env.fake.mode = "error";
      const message = testMessage();
      await env.outbox.transaction((ctx) => ctx.enqueue({ queue: "EMERGENCY", message })); // 이 뒤로 API는 다시 쓰지 않는다
      env.fake.mode = "ok";
      await ageRows();
      env.fake.calls.length = 0;

      const worker = env.another();
      const dlqHandler = env.another();
      const workerLoop = worker.outbox.startRepublisher();
      const dlqLoop = dlqHandler.outbox.startRepublisher();
      try {
        await vi.waitFor(() => expect(env.fake.sendCount()).toBeGreaterThanOrEqual(1), {
          timeout: config.outbox.poll_interval_sec * 1000 + 3000,
          interval: 100,
        });
      } finally {
        await workerLoop.stop();
        await dlqLoop.stop();
        await worker.close();
        await dlqHandler.close();
      }
      // 두 프로그램이 함께 돌아도 같은 행은 한 번만 나간다
      expect(env.fake.sendCount()).toBe(1);
      expect(env.fake.calls.find((c) => c.action === "SendMessage")?.input.QueueUrl).toBe(urls.EMERGENCY);
      expect((await rows())[0]?.publishedAt).not.toBeNull();
    });

    it("보낼 큐를 정한 프로그램(긴급 워커)은 다른 큐의 행을 집지 않고 실패 횟수도 쌓지 않는다", async () => {
      // 긴급 워커(`WORKER_QUEUES=emergency`)는 보고서 큐에 보낼 IAM 권한이 없습니다. 보고서 큐 행은 API의 재발송이 보냅니다.
      const worker = env.another({ publishQueues: ["EMERGENCY"] });
      try {
        const emergency = testMessage();
        const report = createEnvelope({
          type: "REPORT_GENERATE",
          idempotencyKey: `REPORT_GENERATE:${randomUUID()}`,
          traceId: `trace-${randomUUID()}`,
          payload: { reportType: "DAILY", recipientId: randomUUID(), date: "2026-12-08", revision: 1 },
        });
        await worker.outbox.transaction(async (ctx) => {
          await ctx.enqueue({ queue: "EMERGENCY", message: emergency });
          await ctx.enqueue({ queue: "REPORT", message: report });
        });
        // 커밋 직후 발행: 긴급 큐 행만 보냅니다.
        expect(env.fake.calls.filter((c) => c.action === "SendMessage").map((c) => c.input.QueueUrl)).toEqual([urls.EMERGENCY]);
        const reportRow = (await rows()).find((row) => row.queue === "REPORT");
        expect(reportRow?.publishedAt).toBeNull();
        expect(reportRow?.publishAttempts).toBe(0);

        // 재발송도 보고서 큐 행은 집지 않습니다.
        await ageRows();
        expect(await worker.outbox.republishDue()).toEqual({ attempted: 0, published: 0 });
        expect((await rows()).find((row) => row.queue === "REPORT")?.publishAttempts).toBe(0);

        // 모든 큐에 보내는 프로그램(API)의 재발송이 보냅니다.
        expect(await env.outbox.republishDue()).toEqual({ attempted: 1, published: 1 });
        expect(env.fake.calls.filter((c) => c.action === "SendMessage").at(-1)?.input.QueueUrl).toBe(urls.REPORT);
      } finally {
        await worker.close();
      }
    });

    it("보낼 큐가 없는 프로그램(정기 워커)은 행을 만들 수는 있지만 보내지 않고 재발송도 돌리지 않는다", async () => {
      const worker = env.another({ publishQueues: [] });
      try {
        await worker.outbox.transaction((ctx) => ctx.enqueue({ queue: "EMERGENCY", message: testMessage() }));
        await ageRows();
        expect(await worker.outbox.republishDue()).toEqual({ attempted: 0, published: 0 });
        const loop = worker.outbox.startRepublisher();
        await loop.stop();
        expect(env.fake.sendCount()).toBe(0);
        const [row] = await rows();
        expect(row?.publishedAt).toBeNull();
        expect(row?.publishAttempts).toBe(0);
      } finally {
        await worker.close();
      }
    });

    it("여러 프로그램이 동시에 돌려도 같은 행을 함께 집지 않는다", async () => {
      env.fake.mode = "error";
      const total = 18;
      for (let i = 0; i < total; i += 1) {
        await env.outbox.transaction((ctx) => ctx.enqueue({ queue: "EMERGENCY", message: testMessage() }));
      }
      env.fake.mode = "slow";
      env.fake.latencyMs = 300; // 한 프로그램이 행을 쥐고 있는 동안 다른 프로그램이 시작하게 한다
      await ageRows();
      env.fake.calls.length = 0;

      const worker = env.another();
      const dlqHandler = env.another();
      try {
        const results = await Promise.all([env.outbox.republishDue(), worker.outbox.republishDue(), dlqHandler.outbox.republishDue()]);
        expect(results.reduce((sum, r) => sum + r.published, 0)).toBe(results.reduce((sum, r) => sum + r.attempted, 0));
        // 한 번 더 돌려 남은 행까지 모두 보낸다
        await env.outbox.republishDue();
        await worker.outbox.republishDue();
      } finally {
        await worker.close();
        await dlqHandler.close();
      }
      const bodies = env.fake.sentBodies();
      expect(bodies).toHaveLength(total);
      expect(new Set(bodies).size).toBe(total); // 같은 메시지가 두 번 나가지 않았다
      expect((await rows()).every((row) => row.publishedAt !== null)).toBe(true);
    }, 30_000);
  });

  describe("일반 알림 요청 함수", () => {
    it("참조 ID는 종류가 정한 칼럼에 들어간다", async () => {
      const { agency, user } = await createUser(env.db);
      await createPushToken(env.db, user.id);
      const recipient = await createRecipient(env.db, agency.id);

      const result = await env.outbox.transaction((ctx) =>
        requestGeneralNotification(ctx, {
          userId: user.id,
          type: "DEVICE_OFFLINE",
          reference: { kind: "recipient", id: recipient.id },
          traceId: "trace-ref",
        }),
      );
      const [notification] = await env.db.select().from(notifications).where(eq(notifications.id, result.notificationId));
      expect(notification).toMatchObject({ recipientId: recipient.id, incidentId: null, reportId: null, visitLogId: null });
    });

    it("받는 사람에게 푸시 토큰이 있으면 알림 행(일반 채널)과 `PUSH_SEND`(보고서 큐, `GENERAL`)가 함께 생기고 보내진다", async () => {
      const { user } = await createUser(env.db);
      await createPushToken(env.db, user.id);

      const result = await env.outbox.transaction((ctx) =>
        requestGeneralNotification(ctx, { userId: user.id, type: "ACCOUNT_APPROVED", reference: null, traceId: "trace-2" }),
      );
      expect(result.isPushQueued).toBe(true);

      const [notification] = await env.db.select().from(notifications).where(eq(notifications.id, result.notificationId));
      expect(notification).toMatchObject({ userId: user.id, channel: "GENERAL", type: "ACCOUNT_APPROVED", status: "QUEUED", step: null });
      const [outbox] = await rows();
      expect(outbox).toMatchObject({ queue: "REPORT", messageType: "PUSH_SEND", publishedAt: expect.any(Date) });
      expect(outbox?.envelope).toMatchObject({
        idempotencyKey: `PUSH_SEND:${result.notificationId}`,
        payload: { notificationId: result.notificationId, step: null, target: "GENERAL" },
      });
      expect(env.fake.calls.find((c) => c.action === "SendMessage")?.input.QueueUrl).toBe(urls.REPORT);
      // 보낸 메시지에도 푸시 문구에도 개인정보가 없다
      expect(env.fake.sentBodies()[0]).not.toContain(user.id);
      expect(`${notification?.title}${notification?.body}`).not.toMatch(/테스트 담당자/);
    });

    it("푸시 토큰이 없으면 알림 행만 만들고 아웃박스는 만들지 않는다", async () => {
      const { user } = await createUser(env.db);

      const result = await env.outbox.transaction((ctx) =>
        requestGeneralNotification(ctx, { userId: user.id, type: "SESSION_EXPIRING", reference: null, traceId: "trace-3" }),
      );
      expect(result.isPushQueued).toBe(false);
      const found = await env.db.select().from(notifications).where(eq(notifications.id, result.notificationId));
      expect(found).toHaveLength(1);
      expect(await rows()).toHaveLength(0);
      expect(env.fake.sendCount()).toBe(0);
    });

    it("호출한 쪽 트랜잭션이 되돌려지면 알림 행과 아웃박스 행이 모두 없다", async () => {
      const { user } = await createUser(env.db);
      await createPushToken(env.db, user.id);
      const countBefore = (await env.db.select().from(notifications)).length;

      await expect(
        env.outbox.transaction(async (ctx) => {
          await requestGeneralNotification(ctx, { userId: user.id, type: "ACCOUNT_APPROVED", reference: null, traceId: "trace-4" });
          throw new Error("호출한 쪽의 상태 변경 실패");
        }),
      ).rejects.toThrow("상태 변경 실패");
      expect((await env.db.select().from(notifications)).length).toBe(countBefore);
      expect(await rows()).toHaveLength(0);
    });

    it("일반 채널 종류가 아니거나 가리킬 수 없는 대상이면 만들지 않는다", async () => {
      const { user } = await createUser(env.db);
      const ask = (type: string, reference: { kind: "report" | "incident" | "visitLog" | "recipient"; id: string } | null) =>
        env.outbox.transaction((ctx) =>
          requestGeneralNotification(ctx, { userId: user.id, type: type as never, reference, traceId: "trace-5" }),
        );
      await expect(ask("INCIDENT_STEP", null)).rejects.toThrow(OutboxInputError); // 긴급 채널 종류
      await expect(ask("ACCOUNT_APPROVED", { kind: "report", id: randomUUID() })).rejects.toThrow(OutboxInputError);
      await expect(ask("REPORT_PENDING", null)).rejects.toThrow(OutboxInputError);
      const none = await env.db.select().from(notifications).where(eq(notifications.userId, user.id));
      expect(none).toHaveLength(0);
    });

    it("재발송이 남은 일반 알림 메시지를 보고서 큐로 다시 보낸다", async () => {
      const { user } = await createUser(env.db);
      await createPushToken(env.db, user.id);
      env.fake.mode = "error";
      await env.outbox.transaction((ctx) =>
        requestGeneralNotification(ctx, { userId: user.id, type: "ACCOUNT_APPROVED", reference: null, traceId: "trace-6" }),
      );
      env.fake.mode = "ok";
      await ageRows();
      env.fake.calls.length = 0;
      expect(await env.outbox.republishDue()).toEqual({ attempted: 1, published: 1 });
      expect(env.fake.calls.find((c) => c.action === "SendMessage")?.input.QueueUrl).toBe(urls.REPORT);
    });
  });
});


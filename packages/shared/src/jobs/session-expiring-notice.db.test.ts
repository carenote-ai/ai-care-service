import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashRefreshToken } from "../auth/refresh-token.js";
import { notifications, outboxMessages, pushTokens, refreshTokens } from "../db/schema/index.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createUser } from "../queue/test-fixtures.js";
import { runSessionExpiringNoticeJob } from "./session-expiring-notice.js";

// 이슈 #153 할 일 6: 갱신 토큰 만료 3일 전 SESSION_EXPIRING 알림. 하루에 한 번, 같은 사용자·같은 만료에는 한 번만.

const DAY_MS = 24 * 60 * 60 * 1000;
const notice = config.auth.refresh_expiring_notice_day;

describe.skipIf(!TEST_DB_URL)("로그인 만료 알림 (#153)", () => {
  let env: QueueTestEnv;
  const silent = (() => {
    const noop = () => undefined;
    const logger = { error: noop, warn: noop, info: noop, debug: noop, child: () => logger };
    return logger;
  })();

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });

  async function userWithToken(expiresInDays: number, options: { push?: boolean } = {}): Promise<string> {
    const { user } = await createUser(env.db);
    await env.db.insert(refreshTokens).values({ userId: user.id, tokenHash: hashRefreshToken(randomUUID()), expiresAt: new Date(Date.now() + expiresInDays * DAY_MS) });
    if (options.push) {
      await env.db.insert(pushTokens).values({ userId: user.id, fcmToken: `fcm-${randomUUID()}`, platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    }
    return user.id;
  }

  const noticesOf = (userId: string) =>
    env.db.select().from(notifications).where(and(eq(notifications.userId, userId), eq(notifications.type, "SESSION_EXPIRING")));

  const run = (runDate: string) => runSessionExpiringNoticeJob({ db: env.db, outbox: env.outbox, config, logger: silent, runDate });

  it("만료가 알림 기간 안인 사용자에게만 본인 대상 일반 알림을 만든다", async () => {
    const soon = await userWithToken(notice - 0.5, { push: true });
    const later = await userWithToken(notice + 1);

    const outcome = await run("2026-12-01");

    expect(outcome.status).toBe("done");
    const [row] = await noticesOf(soon);
    expect(row).toMatchObject({ channel: "GENERAL", userId: soon, incidentId: null, reportId: null, recipientId: null });
    expect(await noticesOf(later)).toHaveLength(0);

    // 푸시 토큰이 있으면 보고서 큐에 일반 채널 PUSH_SEND가 들어간다
    const pushes = await env.db.select({ queue: outboxMessages.queue, envelope: outboxMessages.envelope }).from(outboxMessages).where(eq(outboxMessages.messageType, "PUSH_SEND"));
    const mine = pushes.find((item) => (item.envelope as { payload: { notificationId: string } }).payload.notificationId === row!.id);
    expect(mine?.queue).toBe("REPORT");
    expect(mine?.envelope).toMatchObject({ payload: { target: "GENERAL", step: null } });
  });

  it("다음 날 다시 돌아도 같은 만료에는 또 보내지 않는다", async () => {
    const id = await userWithToken(notice - 0.5);

    await run("2026-12-02");
    const second = await run("2026-12-03");

    expect(second).toMatchObject({ status: "done", result: { alreadyNotified: expect.any(Number) } });
    expect(await noticesOf(id)).toHaveLength(1);
  });

  it("다시 로그인해 만료가 늦춰진 뒤 새 알림 기간에 들어오면 다시 받는다", async () => {
    const id = await userWithToken(notice - 0.5);
    await run("2026-12-04");
    // 첫 알림을 지난 만료의 알림 기간 앞으로 당겨, 그 뒤 새 토큰의 만료가 다시 다가온 상황을 만든다
    await env.db
      .update(notifications)
      .set({ createdAt: new Date(Date.now() - 2 * notice * DAY_MS) })
      .where(and(eq(notifications.userId, id), eq(notifications.type, "SESSION_EXPIRING")));

    await run("2026-12-05");

    expect(await noticesOf(id)).toHaveLength(2);
  });

  it("같은 날 두 번 불러도 한 번만 돈다", async () => {
    await userWithToken(notice - 0.5);
    await run("2026-12-06");
    const again = await run("2026-12-06");

    expect(again).toEqual({ status: "skipped" });
  });
});

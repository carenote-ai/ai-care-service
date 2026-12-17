import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { createLogger } from "../logger.js";
import type { OpsAlertInput } from "../ops-alert/catalog.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createUser } from "../queue/test-fixtures.js";
import { checkPushFailureRate } from "./push-failure-monitor.js";

// 이슈 #98 완료 조건: 5분 동안 발송의 20%가 실패하면 운영 알림이 한 번 가고, 5%면 가지 않습니다.

const { notificationEvents, notifications } = schema;

describe.skipIf(!TEST_DB_URL)("푸시 전달 실패율 감시 (#98)", () => {
  let env: QueueTestEnv;
  let userId: string;
  beforeAll(async () => {
    env = await setupQueueTestEnv();
    userId = (await createUser(env.db)).user.id;
  });
  afterAll(async () => {
    await env?.close();
  });

  /** 직전 시간 칸 안에 발송 결과 `total`건(그 가운데 `failed`건 실패)을 넣습니다. */
  async function record(total: number, failed: number) {
    const windowMs = config.alert.push_fail_window_min * 60_000;
    const recordedAt = new Date(Math.floor(Date.now() / windowMs) * windowMs - 1000);
    for (let index = 0; index < total; index += 1) {
      const id = randomUUID();
      const status = index < failed ? "FAILED" : "SENT";
      await env.db.insert(notifications).values({ id, userId, type: "ACCOUNT_APPROVED", channel: "GENERAL", status, title: "시험", body: "시험" });
      await env.db.insert(notificationEvents).values({ notificationId: id, status, occurredAt: recordedAt, recordedAt, source: "WORKER" });
    }
  }

  async function check() {
    const alerts: OpsAlertInput[] = [];
    await checkPushFailureRate({
      db: env.db,
      alert: config.alert,
      logger: createLogger({ service: "test", write: () => undefined }),
      sendOpsAlert: async (input) => {
        alerts.push(input);
        return { status: "SENT", attempts: 1 };
      },
    });
    return alerts;
  }

  // `notification_events`는 지울 수 없어 시험 하나에서 같은 칸에 차례로 더합니다.
  it("실패가 5%거나 기준과 같거나 발송이 없으면 보내지 않고, 기준을 넘으면 시간 칸 하나에 같은 중복 방지 값으로 알린다", async () => {
    expect(await check()).toEqual([]);
    await record(20, 1); // 5%
    expect(await check()).toEqual([]);
    await record(20, 3); // 4/40 = 10%
    expect(await check()).toEqual([]);
    await record(10, 6); // 10/50 = 20%
    const alerts = await check();
    expect(alerts).toEqual([expect.objectContaining({ kind: "PUSH_FAIL_RATE_HIGH", reason: "PUSH_FAILED" })]);
    expect(Number(alerts[0]!.discriminator) % (config.alert.push_fail_window_min * 60)).toBe(0);
    expect((await check())[0]!.discriminator).toBe(alerts[0]!.discriminator);
  });
});

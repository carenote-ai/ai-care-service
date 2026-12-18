import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pushTokens, recipientDevices } from "../db/schema/index.js";
import { createDbFcmTokenStore } from "../notification/fcm-dispatcher.js";
import { setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createRecipient, createUser } from "../queue/test-fixtures.js";
import { recipientPhonesFromDb } from "./recipient-phones.js";

// 이슈 #170: 대상자 폰 목록의 실제 DB 구현. 연결을 끊은 폰과 다른 대상자의 폰은 빠집니다. 방법은 packages/shared/db/README.md.

describe.skipIf(!TEST_DB_URL)("대상자 폰 목록 (#170)", () => {
  let env: QueueTestEnv;
  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });

  const phoneOf = async (recipientId: string) => {
    const [row] = await env.db.insert(recipientDevices).values({ recipientId, tokenId: randomUUID(), appVersion: "1.0.0" }).returning();
    return row!;
  };

  it("연결을 끊지 않은 그 대상자의 폰만 돌려준다", async () => {
    const { agency } = await createUser(env.db);
    const mine = await createRecipient(env.db, agency.id);
    const other = await createRecipient(env.db, agency.id);
    const active = await phoneOf(mine.id);
    const revoked = await phoneOf(mine.id);
    await env.db.update(recipientDevices).set({ revokedAt: new Date() }).where(eq(recipientDevices.id, revoked.id));
    const others = await phoneOf(other.id);

    const ids = await recipientPhonesFromDb.listActivePhones(env.db, mine.id);
    expect(ids).toEqual([active.id]);
    expect(ids).not.toContain(revoked.id);
    expect(ids).not.toContain(others.id);
  });

  it("FCM 토큰 저장소는 대상자 폰의 토큰을 주되, 연결을 끊은 폰의 토큰은 주지 않는다", async () => {
    const { agency } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    const active = await phoneOf(recipient.id);
    const revoked = await phoneOf(recipient.id);
    const token = (recipientDeviceId: string) => ({ recipientDeviceId, fcmToken: `test-only-${randomUUID()}`, platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    const [a] = await env.db.insert(pushTokens).values(token(active.id)).returning();
    await env.db.insert(pushTokens).values(token(revoked.id));
    await env.db.update(recipientDevices).set({ revokedAt: new Date() }).where(eq(recipientDevices.id, revoked.id));

    const store = createDbFcmTokenStore(env.db);
    expect(await store.listTokens({ recipientDeviceId: active.id })).toEqual([a!.fcmToken]);
    expect(await store.listTokens({ recipientDeviceId: revoked.id })).toEqual([]);
    await store.deleteToken({ recipientDeviceId: active.id }, a!.fcmToken);
    expect(await store.listTokens({ recipientDeviceId: active.id })).toEqual([]);
  });

  it("폰이 없으면 빈 목록이다", async () => {
    const { agency } = await createUser(env.db);
    const recipient = await createRecipient(env.db, agency.id);
    expect(await recipientPhonesFromDb.listActivePhones(env.db, recipient.id)).toEqual([]);
  });
});

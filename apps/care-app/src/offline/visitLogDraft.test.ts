import { describe, expect, it } from "vitest";
import { createMemorySecureStorage } from "./secureStorage.js";
import { createVisitLogDraftStore } from "./visitLogDraft.js";

const HOUR = 60 * 60 * 1000;
const RETENTION_HOUR = 24;

function setup(start = Date.UTC(2026, 11, 17, 1, 0)) {
  const storage = createMemorySecureStorage();
  const clock = { now: start };
  const store = createVisitLogDraftStore({ storage, retentionHour: RETENTION_HOUR, now: () => clock.now });
  return { storage, clock, store };
}

const entry = { userId: "u1", visitLogId: null, recipientId: "r1", fields: { serviceType: "VISIT", memo: "메모" } };

describe("안부확인 입력 임시 저장(F-VLOG-06)", () => {
  it("저장한 값을 같은 사람이 다시 읽는다", async () => {
    const { store } = setup();
    await store.save(entry);
    const loaded = await store.load("u1");
    expect(loaded).toMatchObject(entry);
    expect(await store.exists()).toBe(true);
  });

  it("같은 기록을 이어 써도 처음 만든 시각은 그대로이고, 기한은 그 시각부터 잰다", async () => {
    const { store, clock } = setup();
    await store.save(entry);
    const createdAt = clock.now;
    clock.now += 23 * HOUR;
    await store.save({ ...entry, fields: { memo: "고침" } });
    expect((await store.load("u1"))?.createdAt).toBe(createdAt);
    clock.now = createdAt + RETENTION_HOUR * HOUR;
    expect(await store.load("u1")).toBeNull();
  });

  it("retention.draft_hour 직전에는 남고, 지나면 지운다", async () => {
    const { store, storage, clock } = setup();
    await store.save(entry);
    clock.now += RETENTION_HOUR * HOUR - 1;
    expect(await store.load("u1")).not.toBeNull();
    clock.now += 1;
    await store.purgeIfExpired();
    expect(await storage.get("visitLogDraft")).toBeNull();
    expect(await store.exists()).toBe(false);
  });

  it("다른 기록을 쓰기 시작하면 그 기록의 임시 저장으로 바뀌고 시각을 새로 잰다", async () => {
    const { store, clock } = setup();
    await store.save(entry);
    clock.now += 5 * HOUR;
    await store.save({ ...entry, visitLogId: "v1" });
    const loaded = await store.load("u1");
    expect(loaded?.visitLogId).toBe("v1");
    expect(loaded?.createdAt).toBe(clock.now);
  });

  it("다른 사람으로 읽으면 보이지 않고 지운다", async () => {
    const { store, storage } = setup();
    await store.save(entry);
    expect(await store.load("u2")).toBeNull();
    expect(await storage.get("visitLogDraft")).toBeNull();
  });

  it("지우면 남지 않는다(로그아웃·서버 저장 성공)", async () => {
    const { store } = setup();
    await store.save(entry);
    await store.clear();
    expect(await store.load("u1")).toBeNull();
  });

  it("못 읽는 값과 기기 시각이 만든 시각보다 앞선 값은 지운다", async () => {
    const { store, storage, clock } = setup();
    await storage.set("visitLogDraft", "{깨짐");
    expect(await store.load("u1")).toBeNull();
    expect(await storage.get("visitLogDraft")).toBeNull();

    await store.save(entry);
    clock.now -= HOUR;
    expect(await store.load("u1")).toBeNull();
    expect(await storage.get("visitLogDraft")).toBeNull();
  });
});

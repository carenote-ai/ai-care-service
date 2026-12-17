import { describe, expect, it } from "vitest";
import { createOfflineListStore } from "./offlineList.js";
import { createMemorySecureStorage } from "./secureStorage.js";

const DAY = 24 * 60 * 60 * 1000;
const kim = { id: "11111111-1111-4111-8111-111111111111", recipientCode: "RC-0001", name: "김순자", phone: "010-1111-2222" };
const lee = { id: "22222222-2222-4222-8222-222222222222", recipientCode: "RC-0002", name: "이영희", phone: null };

function setup(retentionDay = 7) {
  const storage = createMemorySecureStorage();
  const clock = { now: 1_000_000 };
  const store = createOfflineListStore({ storage, retentionDay, now: () => clock.now });
  return { storage, clock, store };
}

describe("서버 없이 보는 목록 저장", () => {
  it("저장한 목록을 읽고 recipientId로 한 명을 찾는다", async () => {
    const { store } = setup();
    await store.replace([kim, lee]);
    expect(await store.load()).toEqual([kim, lee]);
    expect(await store.find(lee.id)).toEqual(lee);
    expect(await store.find("33333333-3333-4333-8333-333333333333")).toBeNull();
  });

  it("허용 목록 밖의 값(주소 등)이 섞여 와도 네 칸만 저장한다", async () => {
    const { store, storage } = setup();
    await store.replace([{ ...kim, address: "서울시 어딘가", diagnosis: "고혈압" } as typeof kim]);
    const raw = (await storage.get("offlineRecipients")) ?? "";
    expect(raw).not.toContain("서울시");
    expect(raw).not.toContain("고혈압");
  });

  it("7일(설정값)이 지나면 읽을 때 지운다", async () => {
    const { store, storage, clock } = setup(7);
    await store.replace([kim]);
    clock.now += 7 * DAY - 1;
    expect(await store.load()).toEqual([kim]);
    clock.now += 1;
    expect(await store.load()).toBeNull();
    expect(await storage.get("offlineRecipients")).toBeNull();
  });

  it("갱신하면 기한을 다시 센다", async () => {
    const { store, clock } = setup(7);
    await store.replace([kim]);
    clock.now += 6 * DAY;
    await store.replace([kim, lee]);
    clock.now += 6 * DAY;
    expect(await store.load()).toEqual([kim, lee]);
  });

  it("앱을 켤 때 기한이 지난 것을 지운다", async () => {
    const { store, storage, clock } = setup(7);
    await store.replace([kim]);
    clock.now += 8 * DAY;
    await store.purgeIfExpired();
    expect(await storage.get("offlineRecipients")).toBeNull();
  });

  it("배정이 모두 풀려 빈 목록이 오면 지운다", async () => {
    const { store, storage } = setup();
    await store.replace([kim]);
    await store.replace([]);
    expect(await storage.get("offlineRecipients")).toBeNull();
  });

  it("기기 시각이 하루보다 크게 되돌려져 나이를 믿을 수 없으면 지운다", async () => {
    const { store, storage, clock } = setup();
    await store.replace([kim]);
    clock.now -= 2 * DAY;
    expect(await store.load()).toBeNull();
    expect(await storage.get("offlineRecipients")).toBeNull();
  });

  it("못 읽는 값은 지우고 없는 것으로 본다", async () => {
    const { store, storage } = setup();
    await storage.set("offlineRecipients", "{깨진 값");
    expect(await store.load()).toBeNull();
    expect(await storage.get("offlineRecipients")).toBeNull();
  });

  it("clear는 목록을 지운다", async () => {
    const { store } = setup();
    await store.replace([kim]);
    await store.clear();
    expect(await store.load()).toBeNull();
  });

  it("지우기가 한 번 실패하면 다시 시도한다", async () => {
    const inner = createMemorySecureStorage();
    let failures = 1;
    const storage = { ...inner, remove: async (key: string) => (failures-- > 0 ? Promise.reject(new Error("commit")) : inner.remove(key)) };
    const store = createOfflineListStore({ storage, retentionDay: 7 });
    await store.replace([kim]);
    await store.clear();
    expect(await inner.get("offlineRecipients")).toBeNull();
  });
});

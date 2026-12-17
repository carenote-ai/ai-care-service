import { describe, expect, it } from "vitest";
import { createMemorySecureStorage } from "../offline/secureStorage.js";
import { loadSecureRefreshTokenStore } from "./secureRefreshTokenStore.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("갱신 토큰 보관(기기 암호화 저장소)", () => {
  it("시작할 때 저장소의 토큰을 읽어 동기로 돌려준다", async () => {
    const store = await loadSecureRefreshTokenStore(createMemorySecureStorage({ refreshToken: "rt-1" }));
    expect(store.get()).toBe("rt-1");
  });

  it("set은 저장소에 쓰고 다음 실행 때 읽힌다", async () => {
    const storage = createMemorySecureStorage();
    const store = await loadSecureRefreshTokenStore(storage);
    store.set("rt-2");
    expect(store.get()).toBe("rt-2");
    await flush();
    expect((await loadSecureRefreshTokenStore(storage)).get()).toBe("rt-2");
  });

  it("set 바로 뒤 clear를 해도 토큰이 되살아나지 않는다", async () => {
    const storage = createMemorySecureStorage();
    const store = await loadSecureRefreshTokenStore(storage);
    store.set("rt-3");
    store.clear();
    await flush();
    expect(store.get()).toBeNull();
    expect(await storage.get("refreshToken")).toBeNull();
  });

  it("저장소를 읽지 못하면 토큰 없음으로 시작한다", async () => {
    const broken = { get: async () => Promise.reject(new Error("keystore")), set: async () => undefined, remove: async () => undefined };
    expect((await loadSecureRefreshTokenStore(broken)).get()).toBeNull();
  });

  it("저장소에 쓰지 못해도 이번 실행은 계속된다", async () => {
    const broken = { get: async () => null, set: async () => Promise.reject(new Error("full")), remove: async () => undefined };
    const store = await loadSecureRefreshTokenStore(broken);
    store.set("rt-4");
    await flush();
    expect(store.get()).toBe("rt-4");
  });

  it("지우기가 한 번 실패해도 다시 시도해 토큰이 되살아나지 않는다", async () => {
    const inner = createMemorySecureStorage({ refreshToken: "rt-5" });
    let failures = 1;
    const storage = { ...inner, remove: async (key: string) => (failures-- > 0 ? Promise.reject(new Error("commit")) : inner.remove(key)) };
    const store = await loadSecureRefreshTokenStore(storage);
    store.clear();
    await flush();
    expect(await inner.get("refreshToken")).toBeNull();
  });
});

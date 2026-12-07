// 표시한 알림 ID를 기기에 기억하고, 같은 ID가 다시 오면 알림을 띄우지 않는다(명세 03 F-NTF-02 5번).
import { describe, expect, it } from "vitest";
import { createSeenNotifications } from "./seenNotifications.js";

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => map.get(k) ?? null,
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => void map.set(k, v),
  };
}

describe("createSeenNotifications", () => {
  it("처음 보는 ID는 add가 true, 다시 보면 false", () => {
    const seen = createSeenNotifications(memoryStorage());
    expect(seen.markIfNew("n-1")).toBe(true);
    expect(seen.markIfNew("n-1")).toBe(false);
    expect(seen.markIfNew("n-2")).toBe(true);
  });

  it("앱을 다시 열어도(저장소가 같으면) 기억한다", () => {
    const storage = memoryStorage();
    createSeenNotifications(storage).markIfNew("n-1");
    expect(createSeenNotifications(storage).markIfNew("n-1")).toBe(false);
  });

  it("오래된 ID부터 잊는다(저장 개수 제한)", () => {
    const seen = createSeenNotifications(memoryStorage(), { limit: 3 });
    for (const id of ["a", "b", "c", "d"]) seen.markIfNew(id);
    expect(seen.markIfNew("d")).toBe(false);
    expect(seen.markIfNew("a")).toBe(true);
  });

  it("저장소를 쓸 수 없어도 이 실행 동안은 중복을 막는다", () => {
    const broken = {
      getItem() {
        throw new Error("blocked");
      },
      setItem() {
        throw new Error("blocked");
      },
    } as unknown as Storage;
    const seen = createSeenNotifications(broken);
    expect(seen.markIfNew("n-1")).toBe(true);
    expect(seen.markIfNew("n-1")).toBe(false);
  });
});

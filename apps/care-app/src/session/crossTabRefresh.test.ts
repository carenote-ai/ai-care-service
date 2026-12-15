import { describe, expect, it, vi } from "vitest";
import { createFakeBrowser } from "../testing/fakeTabs.js";
import { CrossTabRefresh, type SharedRefresh } from "./crossTabRefresh.js";

// 탭 사이 갱신 한 번만 (F-AUTH-04 3번, 부록 B 329번, #640)

const okResult = (n: number): SharedRefresh => ({ kind: "ok", accessToken: `access-${n}`, accessTokenExpiresAt: "2026-12-15T12:15:00+09:00" });

/** 부를 때마다 숫자를 올리고, `release()` 전까지 끝나지 않는 가짜 서버 갱신 */
function slowSend() {
  let calls = 0;
  let releaseAll: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => (releaseAll = resolve));
  const send = vi.fn(async () => {
    calls += 1;
    const n = calls;
    await gate;
    return okResult(n);
  });
  return { send, release: () => releaseAll?.() };
}

describe("CrossTabRefresh", () => {
  it("두 탭이 동시에 갱신해도 서버에는 한 번만 보내고 결과를 나눠 쓴다", async () => {
    const browser = createFakeBrowser();
    const [a, b] = [browser.tab(), browser.tab()];
    const { send, release } = slowSend();
    const both = Promise.all([a.run(send), b.run(send)]);
    release();
    const [ra, rb] = await both;
    expect(send).toHaveBeenCalledTimes(1);
    expect(ra).toEqual(okResult(1));
    expect(rb).toEqual(okResult(1));
  });

  it("세 탭이어도 한 번만 보낸다", async () => {
    const browser = createFakeBrowser();
    const tabs = [browser.tab(), browser.tab(), browser.tab()];
    const { send, release } = slowSend();
    const all = Promise.all(tabs.map((t) => t.run(send)));
    release();
    expect(new Set((await all).map((r) => (r.kind === "ok" ? r.accessToken : r.kind)))).toEqual(new Set(["access-1"]));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("잠금이 먼저 넘어오고 끝났다는 알림이 늦게 와도, 시작 알림을 본 탭은 기다렸다가 그 결과를 쓴다", async () => {
    const browser = createFakeBrowser({ deliveryDelayMs: 30 });
    const [a, b] = [browser.tab(), browser.tab()];
    const first = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 60)); // 시작 알림(30ms)이 b에 닿을 만큼
      return okResult(1);
    });
    const second = vi.fn(async () => okResult(2));
    const pa = a.run(first);
    await new Promise((r) => setTimeout(r, 40));
    const rb = await b.run(second);
    expect(await pa).toEqual(okResult(1));
    expect(rb).toEqual(okResult(1));
    expect(second).not.toHaveBeenCalled();
  });

  it("다른 탭의 갱신이 끝난 뒤에 새로 갱신하면 지난 결과를 쓰지 않고 직접 보낸다", async () => {
    const browser = createFakeBrowser();
    const [a, b] = [browser.tab(), browser.tab()];
    await a.run(async () => okResult(1));
    await new Promise((r) => setTimeout(r, 5));
    const send = vi.fn(async () => okResult(2));
    expect(await b.run(send)).toEqual(okResult(2));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("먼저 보낸 탭이 연결 실패로 결과가 없으면 기다리던 탭이 직접 보낸다", async () => {
    const browser = createFakeBrowser();
    const [a, b] = [browser.tab(), browser.tab()];
    const failing = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10));
      throw new Error("network");
    });
    const send = vi.fn(async () => okResult(2));
    const pa = a.run(failing);
    const pb = b.run(send);
    await expect(pa).rejects.toThrow("network");
    expect(await pb).toEqual(okResult(2));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("로그인이 풀렸다는 결과(lost)도 나눠 쓴다", async () => {
    const browser = createFakeBrowser();
    const [a, b] = [browser.tab(), browser.tab()];
    const { send, release } = slowSend();
    const lost = vi.fn(async (): Promise<SharedRefresh> => {
      await send();
      return { kind: "lost" };
    });
    const both = Promise.all([a.run(lost), b.run(lost)]);
    release();
    expect(await both).toEqual([{ kind: "lost" }, { kind: "lost" }]);
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("Web Locks가 없으면 바로 보낸다(탭 안 규칙은 SessionManager가 맡음)", async () => {
    const lone = new CrossTabRefresh({ locks: null, channel: null });
    const send = vi.fn(async () => okResult(1));
    await Promise.all([lone.run(send), lone.run(send)]);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

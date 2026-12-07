import { describe, expect, it, vi } from "vitest";
import { NetworkError } from "../api/index.js";
import { createMemoryCookieJar } from "../mocks/mockServer.js";
import { createHarness, memoryRefreshTokenStore } from "../testing/renderApp.js";

describe("SessionManager", () => {
  it("쿠키 방식: 갱신 토큰을 앱이 보관하지 않고, 새 앱 인스턴스(새로 고침)가 쿠키로 세션을 잇는다", async () => {
    const cookieJar = createMemoryCookieJar();
    const first = createHarness({ cookieJar });
    await first.services.session.login("TEST-S01", "x");
    expect(first.services.session.getAccessToken()).toBeTruthy();

    // 새로 고침: 메모리의 접근 토큰은 사라지고 쿠키만 남습니다.
    const second = createHarness({ cookieJar, server: first.server });
    expect(second.services.session.getAccessToken()).toBeNull();
    await expect(second.services.session.restore()).resolves.toBe(true);
    expect(second.services.session.getAccessToken()).toBeTruthy();
  });

  it("쿠키가 없으면 세션을 잇지 못한다", async () => {
    await expect(createHarness().services.session.restore()).resolves.toBe(false);
  });

  it("본문 방식: 갱신 토큰을 개발용 저장소에 두고 그것으로 잇는다", async () => {
    const store = memoryRefreshTokenStore();
    const a = createHarness({ delivery: "BODY", refreshTokenStore: store });
    await a.services.session.login("TEST-S01", "x");
    expect(store.get()).toBeTruthy();
    const b = createHarness({ delivery: "BODY", refreshTokenStore: store, server: a.server });
    await expect(b.services.session.restore()).resolves.toBe(true);
  });

  it("본문 방식인데 저장된 갱신 토큰이 없으면 서버를 부르지 않고 false", async () => {
    const fetchImpl = vi.fn();
    const h = createHarness({ delivery: "BODY", fetch: fetchImpl as unknown as typeof fetch });
    await expect(h.services.session.restore()).resolves.toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("접근 토큰이 끝난 뒤 요청하면 조용히 갱신하고 이어 간다", async () => {
    const h = createHarness();
    await h.services.session.login("TEST-S01", "x");
    h.server.expireAccessTokens();
    const lost = vi.fn();
    h.services.session.onSessionLost(lost);
    await expect(h.services.api.getMe()).resolves.toMatchObject({ role: "CARE_WORKER" });
    expect(lost).not.toHaveBeenCalled();
  });

  it("동시에 여러 요청이 만료를 만나도 갱신은 한 번만 한다", async () => {
    const h = createHarness();
    await h.services.session.login("TEST-S01", "x");
    h.server.expireAccessTokens();
    const spy = vi.spyOn(h.services.api.auth, "refreshTokens");
    await Promise.all([h.services.api.getMe(), h.services.api.getHomeSummary(), h.services.api.listDashboardRecipients()]);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("갱신 토큰이 폐기되면 로그인이 풀린 것으로 알린다", async () => {
    const h = createHarness();
    await h.services.session.login("TEST-S01", "x");
    h.server.expireAccessTokens();
    h.server.revokeRefreshTokens();
    const lost = vi.fn();
    h.services.session.onSessionLost(lost);
    await expect(h.services.api.getMe()).rejects.toBeTruthy();
    expect(lost).toHaveBeenCalledTimes(1);
    expect(h.services.session.getAccessToken()).toBeNull();
  });

  it("서버에 닿지 못하면 로그인이 풀린 것으로 치지 않고 NetworkError를 올린다", async () => {
    const h = createHarness({
      fetch: (async () => {
        throw new TypeError("offline");
      }) as typeof fetch,
    });
    await expect(h.services.session.restore()).rejects.toBeInstanceOf(NetworkError);
  });

  it("갱신 중 서버 오류(5xx)는 로그인이 풀린 것이 아니라서 갱신 토큰을 지키고 오류를 올린다", async () => {
    const store = memoryRefreshTokenStore();
    store.set("saved-refresh-token");
    const lost = vi.fn();
    const h = createHarness({
      delivery: "BODY",
      refreshTokenStore: store,
      fetch: (async () =>
        new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "m", details: null, traceId: "t" } }), { status: 503 })) as typeof fetch,
    });
    h.services.session.onSessionLost(lost);
    await expect(h.services.session.restore()).rejects.toMatchObject({ status: 503 });
    expect(store.get()).toBe("saved-refresh-token");
    expect(lost).not.toHaveBeenCalled();
  });

  it("로그아웃하면 접근 토큰과 갱신 토큰이 사라지고 서버도 갱신을 거부한다", async () => {
    const h = createHarness();
    await h.services.session.login("TEST-S01", "x");
    await h.services.session.logout();
    expect(h.services.session.getAccessToken()).toBeNull();
    await expect(h.services.session.restore()).resolves.toBe(false);
  });

  it("접근 토큰이 새로 생길 때(로그인·갱신)만 알리고, 지워질 때는 알리지 않는다(실시간 연결이 새 토큰으로 다시 인증하는 데 씀)", async () => {
    const h = createHarness();
    const listener = vi.fn();
    const off = h.services.session.onAccessTokenChange(listener);
    await h.services.session.login("TEST-S01", "x");
    expect(listener).toHaveBeenCalledTimes(1);
    await h.services.session.refreshAccessToken();
    expect(listener).toHaveBeenCalledTimes(2);
    await h.services.session.logout();
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    await h.services.session.login("TEST-S01", "x");
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

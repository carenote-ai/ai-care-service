import { afterEach, describe, expect, it, vi } from "vitest";
import { NetworkError } from "../api/index.js";
import { createMemoryCookieJar } from "../mocks/mockServer.js";
import { createWebSocketRealtime } from "../realtime/index.js";
import { createFakeBrowser } from "../testing/fakeTabs.js";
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

  it("본문 방식은 갱신마다 새 갱신 토큰으로 바꿔 두고, 다음 갱신은 새 값으로 보낸다 (부록 B 334번)", async () => {
    const store = memoryRefreshTokenStore();
    const h = createHarness({ delivery: "BODY", refreshTokenStore: store });
    await h.services.session.login("TEST-S01", "x");
    const first = store.get();
    await expect(h.services.session.refreshAccessToken()).resolves.toBe(true);
    const second = store.get();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    await expect(h.services.session.refreshAccessToken()).resolves.toBe(true);
    expect(store.get()).not.toBe(second);
  });

  it("본문 방식에서 응답의 refreshToken이 null이면(유예 시간 안 재시도) 가진 값을 그대로 둔다", async () => {
    const store = memoryRefreshTokenStore();
    const h = createHarness({ delivery: "BODY", refreshTokenStore: store });
    await h.services.session.login("TEST-S01", "x");
    const kept = store.get();
    vi.spyOn(h.services.api.auth, "refreshTokens").mockResolvedValueOnce({
      accessToken: "access-grace",
      accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString(),
      refreshToken: null,
      refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await expect(h.services.session.refreshAccessToken()).resolves.toBe(true);
    expect(h.services.session.getAccessToken()).toBe("access-grace");
    expect(store.get()).toBe(kept);
  });

  it("탭 사이: 같은 쿠키를 쓰는 두 탭에서 여러 요청이 동시에 만료를 만나도 갱신 요청은 한 번만 나간다", async () => {
    const browser = createFakeBrowser();
    const cookieJar = createMemoryCookieJar();
    const a = createHarness({ cookieJar, crossTab: browser.tab() });
    await a.services.session.login("TEST-S01", "x");
    const b = createHarness({ cookieJar, server: a.server, crossTab: browser.tab() });
    await expect(b.services.session.restore()).resolves.toBe(true);
    a.server.expireAccessTokens();
    const before = a.server.requests.filter((r) => r.path === "/auth/tokens").length;
    await Promise.all([
      a.services.api.getMe(),
      a.services.api.getHomeSummary(),
      b.services.api.getMe(),
      b.services.api.listDashboardRecipients(),
    ]);
    expect(a.server.requests.filter((r) => r.path === "/auth/tokens").length - before).toBe(1);
    // 두 탭이 같은 새 접근 토큰을 쓰고, 쿠키에는 새 갱신 토큰이 남는다
    expect(a.services.session.getAccessToken()).toBe(b.services.session.getAccessToken());
    await expect(a.services.session.refreshAccessToken()).resolves.toBe(true);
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

describe("접근 토큰 만료 시각에 미리 갱신 (이슈 240, 명세 06장 5)", () => {
  // 시험용 mock의 접근 토큰 유효시간은 60초입니다(testing/renderApp.tsx의 TEST_MOCK).
  const TTL_MS = 60_000;
  afterEach(() => {
    vi.useRealTimers();
    setVisibility("visible");
  });

  function setVisibility(state: "visible" | "hidden") {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  }

  async function loggedIn() {
    vi.useFakeTimers();
    const h = createHarness();
    await h.services.session.login("TEST-S01", "x");
    const refresh = vi.spyOn(h.services.api.auth, "refreshTokens");
    return { h, refresh, session: h.services.session };
  }

  it("만료 시각이 되면 API 호출이 없어도 접근 토큰을 갱신하고, 바뀐 토큰을 알린다", async () => {
    const { h, refresh, session } = await loggedIn();
    const first = session.getAccessToken();
    const changed = vi.fn();
    session.onAccessTokenChange(changed);
    await vi.advanceTimersByTimeAsync(TTL_MS - 1);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(session.getAccessToken()).toBeTruthy();
    expect(session.getAccessToken()).not.toBe(first);
    expect(changed).toHaveBeenCalledTimes(1);
    // 새 토큰의 만료 시각에 다시 갱신한다
    await vi.advanceTimersByTimeAsync(TTL_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(h.server.requests.filter((r) => r.path === "/auth/tokens")).toHaveLength(2);
  });

  it("API 호출로 먼저 갱신되면 예약은 새 만료 시각으로 옮겨 가 이중으로 갱신하지 않는다", async () => {
    const { refresh, session } = await loggedIn();
    await vi.advanceTimersByTimeAsync(TTL_MS - 5000);
    await session.refreshAccessToken();
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000); // 처음 만료 시각을 지남
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(TTL_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("로그아웃하면 예약이 사라지고, 로그인이 풀려도(갱신 거절) 다시 예약하지 않는다", async () => {
    const out = await loggedIn();
    await out.session.logout();
    await vi.advanceTimersByTimeAsync(TTL_MS * 3);
    expect(out.refresh).not.toHaveBeenCalled();
    vi.useRealTimers();

    const lost = await loggedIn();
    const onLost = vi.fn();
    lost.session.onSessionLost(onLost);
    lost.h.server.revokeRefreshTokens();
    await vi.advanceTimersByTimeAsync(TTL_MS);
    expect(lost.refresh).toHaveBeenCalledTimes(1);
    expect(lost.session.getAccessToken()).toBeNull();
    await vi.advanceTimersByTimeAsync(TTL_MS * 3);
    expect(lost.refresh).toHaveBeenCalledTimes(1);
  });

  it("세션을 잃었다고 알려도(handleSessionLost) 예약이 사라진다", async () => {
    const { refresh, session } = await loggedIn();
    session.handleSessionLost();
    await vi.advanceTimersByTimeAsync(TTL_MS * 3);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("화면이 숨겨져 타이머가 늦게 돌았어도, 다시 보일 때 만료 시각이 지났으면 바로 갱신한다", async () => {
    const { refresh, session } = await loggedIn();
    setVisibility("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    // 숨겨진 동안 시각만 흘렀고 타이머는 돌지 못했다고 칩니다.
    vi.setSystemTime(Date.now() + TTL_MS + 5000);
    expect(refresh).not.toHaveBeenCalled();
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(session.getAccessToken()).toBeTruthy();
  });

  it("다시 보일 때 아직 만료 전이면 갱신하지 않는다", async () => {
    const { refresh } = await loggedIn();
    vi.setSystemTime(Date.now() + TTL_MS - 5000);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("열린 WebSocket에는 갱신된 새 토큰으로 AUTH를 다시 보낸다", async () => {
    vi.useFakeTimers();
    const sockets: FakeAuthSocket[] = [];
    class FakeAuthSocket {
      readyState = 0;
      sent: Array<{ type: string; payload: { token?: string } }> = [];
      onopen: (() => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(JSON.parse(data));
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    const h = createHarness();
    const session = h.services.session;
    const realtime = createWebSocketRealtime({
      url: "wss://example.test/api/v1/realtime",
      getToken: () => session.getAccessToken(),
      onTokenChange: (listener) => session.onAccessTokenChange(listener),
      refreshToken: () => session.refreshAccessToken(),
      WebSocketImpl: FakeAuthSocket as never,
    });
    await session.login("TEST-S01", "x");
    realtime.subscribe(() => {});
    const ws = sockets[0]!;
    ws.readyState = 1;
    ws.onopen?.();
    const first = session.getAccessToken();
    expect(ws.sent.map((m) => m.payload.token)).toEqual([first]);
    await vi.advanceTimersByTimeAsync(TTL_MS);
    const second = session.getAccessToken();
    expect(second).not.toBe(first);
    expect(sockets).toHaveLength(1); // 연결은 그대로
    expect(ws.sent.map((m) => m.payload.token)).toEqual([first, second]);
    expect(h.server.requests.some((r) => r.path === "/users/me")).toBe(false); // 다른 API 호출 없이 갱신됨
  });
});

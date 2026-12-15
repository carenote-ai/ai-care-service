import { describe, expect, it } from "vitest";
import { createServices } from "../services.js";
import { createFakeBrowser } from "../testing/fakeTabs.js";
import { FakeServer } from "../testing/fakeServer.js";

// 갱신 요청은 한 번에 하나만 (F-AUTH-04 3번, 부록 B 330번, #640). 서버가 갱신마다 쿠키의 갱신 토큰을 바꿉니다.

const refreshCalls = (server: FakeServer) => server.requests.filter((r) => r.method === "POST" && r.path === "/auth/tokens").length;

describe("SessionManager 갱신 한 번만", () => {
  it("한 탭에서 여러 요청이 동시에 만료를 만나도 갱신 요청은 한 번만 나간다", async () => {
    const server = new FakeServer();
    const { api, session } = createServices(server.fetch, "/api/v1");
    await session.login("TEST-A01", "test-only-password");
    server.expireAllAccess();
    const before = refreshCalls(server);
    await Promise.all([api.getMe(), api.getMe(), api.listRecipients()]);
    expect(refreshCalls(server) - before).toBe(1);
  });

  it("탭 사이: 같은 쿠키를 쓰는 두 탭에서 여러 요청이 동시에 만료를 만나도 갱신 요청은 한 번만 나가고, 두 탭이 같은 결과를 쓴다", async () => {
    const server = new FakeServer();
    const browser = createFakeBrowser();
    const a = createServices(server.fetch, "/api/v1", browser.tab());
    const b = createServices(server.fetch, "/api/v1", browser.tab());
    await a.session.login("TEST-A01", "test-only-password");
    await expect(b.session.restore()).resolves.toBe(true);
    server.expireAllAccess();
    const before = refreshCalls(server);
    await Promise.all([a.api.getMe(), a.api.listRecipients(), b.api.getMe(), b.api.listRecipients()]);
    expect(refreshCalls(server) - before).toBe(1);
    expect(a.session.getAccessToken()).toBe(b.session.getAccessToken());
    // 쿠키에는 바뀐 새 갱신 토큰이 있어 다음 갱신도 된다
    await expect(b.session.refreshAccessToken()).resolves.toBe(true);
  });

  it("탭 사이 조정이 없으면(비교) 두 탭이 따로 보낸다", async () => {
    const server = new FakeServer();
    const a = createServices(server.fetch, "/api/v1");
    const b = createServices(server.fetch, "/api/v1");
    await a.session.login("TEST-A01", "test-only-password");
    await b.session.restore();
    server.expireAllAccess();
    const before = refreshCalls(server);
    await Promise.all([a.api.getMe(), b.api.getMe()]);
    expect(refreshCalls(server) - before).toBe(2);
  });
});

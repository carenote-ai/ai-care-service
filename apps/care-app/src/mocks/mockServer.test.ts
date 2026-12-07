import { DashboardItem, ERRORS, ErrorResponse, HomeSummary, IncidentUpdatedPayload, RETRY_AFTER_ERRORS } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { MOCK_ACCOUNTS } from "./fixtures.js";
import { createMemoryCookieJar, createMemoryPersistence, createMockServer } from "./mockServer.js";

function setup(now = () => new Date("2026-12-08T05:00:00Z")) {
  const server = createMockServer({ accessTokenTtlSec: 60, refreshTokenTtlSec: 3600, cookieJar: createMemoryCookieJar(), now });
  const call = (method: string, path: string, init: { body?: unknown; token?: string; cookieHeader?: boolean } = {}) =>
    server.fetch(`/api/v1${path}`, {
      method,
      headers: {
        "X-Requested-With": "carenote-web",
        ...(init.token ? { Authorization: `Bearer ${init.token}` } : {}),
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  const login = async (loginId: string, tokenDelivery = "COOKIE") =>
    call("POST", "/auth/sessions", { body: { loginId, password: "x", clientType: "CARE_APP", tokenDelivery } });
  return { server, call, login };
}

describe("mock 서버는 contracts의 형식을 지킨다", () => {
  it("실패 응답이 ErrorResponse 형식이고 코드·상태·메시지가 ERRORS와 같다", async () => {
    const { login } = setup();
    for (const [loginId, code] of [
      ["NOBODY", "AUTH_INVALID_CREDENTIALS"],
      ["TEST-A01", "AUTH_ROLE_FORBIDDEN"],
      ["TEST-X01", "AUTH_ACCOUNT_NOT_ACTIVE"],
      ["TEST-L01", "AUTH_LOGIN_LOCKED"],
    ] as const) {
      const res = await login(loginId);
      const body = ErrorResponse.parse(await res.json());
      expect(res.status).toBe(ERRORS[code].httpStatus);
      expect(body.error.code).toBe(code);
      expect(body.error.message).toBe(ERRORS[code].message);
    }
  });

  it("retryAfterSec를 싣는 오류 코드는 잠금 응답에 그 값을 싣는다", async () => {
    const { login } = setup();
    const body = ErrorResponse.parse(await (await login("TEST-L01")).json());
    expect(RETRY_AFTER_ERRORS).toContain(body.error.code);
    expect(body.error.details).toMatchObject({ retryAfterSec: expect.any(Number) });
  });

  it("홈 요약과 대상자 목록이 contracts 스키마에 맞는다", async () => {
    const { login, call } = setup();
    const { data } = (await (await login("TEST-S01")).json()) as { data: { accessToken: string } };
    const summary = (await (await call("GET", "/users/me/summary", { token: data.accessToken })).json()) as { data: unknown };
    expect(HomeSummary.safeParse(summary.data).success).toBe(true);
    const list = (await (await call("GET", "/recipients?view=dashboard", { token: data.accessToken })).json()) as { data: unknown[] };
    expect(list.data.length).toBeGreaterThan(0);
    for (const item of list.data) expect(DashboardItem.safeParse(item).success).toBe(true);
  });

  it("보호자는 대상자 목록을 못 본다(403)", async () => {
    const { login, call } = setup();
    const { data } = (await (await login("TEST-G01")).json()) as { data: { accessToken: string } };
    expect((await call("GET", "/recipients?view=dashboard", { token: data.accessToken })).status).toBe(403);
  });

  it("mock 계정 ID는 TEST- 형식이고 실제 이름을 쓰지 않는다(가린 이름만)", () => {
    for (const a of MOCK_ACCOUNTS) {
      expect(a.loginId).toMatch(/^TEST-[A-Z]\d{2}$/);
      expect(a.me.name === "관리자" || /^[가-힣]○○$/.test(a.me.name)).toBe(true);
    }
  });
});

describe("mock 서버의 토큰 동작", () => {
  it("만료된 접근 토큰은 401 AUTH_TOKEN_EXPIRED, 모르는 토큰은 AUTH_TOKEN_INVALID", async () => {
    const { server, login, call } = setup();
    const { data } = (await (await login("TEST-S01")).json()) as { data: { accessToken: string } };
    expect((await call("GET", "/users/me", { token: data.accessToken })).status).toBe(200);
    server.expireAccessTokens();
    const expired = ErrorResponse.parse(await (await call("GET", "/users/me", { token: data.accessToken })).json());
    expect(expired.error.code).toBe("AUTH_TOKEN_EXPIRED");
    const unknown = ErrorResponse.parse(await (await call("GET", "/users/me", { token: "nope" })).json());
    expect(unknown.error.code).toBe("AUTH_TOKEN_INVALID");
  });

  it("쿠키 방식은 갱신 토큰을 본문에 싣지 않고, 쿠키로 갱신하면 갱신 토큰 값은 그대로 유효기간만 늘어난다", async () => {
    let t = new Date("2026-12-08T05:00:00Z").getTime();
    const { login, call } = setup(() => new Date(t));
    const first = (await (await login("TEST-S01")).json()) as { data: { refreshToken: unknown; refreshTokenExpiresAt: string } };
    expect(first.data.refreshToken).toBeNull();
    t += 600_000;
    const refreshed = (await (await call("POST", "/auth/tokens")).json()) as { data: { accessToken: string; refreshTokenExpiresAt: string } };
    expect(refreshed.data.accessToken).toBeTruthy();
    expect(Date.parse(refreshed.data.refreshTokenExpiresAt)).toBeGreaterThan(Date.parse(first.data.refreshTokenExpiresAt));
  });

  it("쿠키로 부르는 갱신은 위조 대책 헤더가 없으면 401 AUTH_TOKEN_INVALID", async () => {
    const { server, login } = setup();
    await login("TEST-S01");
    const res = await server.fetch("/api/v1/auth/tokens", { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("로그아웃하면 갱신 토큰으로 새 토큰을 받을 수 없다", async () => {
    const { login, call } = setup();
    const { data } = (await (await login("TEST-S01")).json()) as { data: { accessToken: string } };
    expect((await call("DELETE", "/auth/sessions/current", { token: data.accessToken })).status).toBe(200);
    expect((await call("POST", "/auth/tokens")).status).toBe(401);
  });
});

describe("mock 서버를 새로 만들어도(브라우저 새로 고침) 저장소가 같으면 세션이 이어진다", () => {
  it("쿠키와 갱신 토큰 표를 저장소에서 읽는다", async () => {
    const cookieJar = createMemoryCookieJar();
    const persistence = createMemoryPersistence();
    const a = createMockServer({ accessTokenTtlSec: 60, refreshTokenTtlSec: 3600, cookieJar, persistence });
    await a.fetch("/api/v1/auth/sessions", {
      method: "POST",
      body: JSON.stringify({ loginId: "TEST-S01", password: "x", clientType: "CARE_APP", tokenDelivery: "COOKIE" }),
    });
    const b = createMockServer({ accessTokenTtlSec: 60, refreshTokenTtlSec: 3600, cookieJar, persistence });
    const res = await b.fetch("/api/v1/auth/tokens", { method: "POST", headers: { "X-Requested-With": "carenote-web" } });
    expect(res.status).toBe(200);
  });
});

describe("사건 상세 mock (GET /incidents/{id})", () => {
  async function token(login: (id: string) => Promise<Response>, id: string) {
    return ((await (await login(id)).json()) as { data: { accessToken: string } }).data.accessToken;
  }

  it("담당자에게는 카메라와 마감 시각까지, 보호자에게는 이름만 있는 요약을 준다", async () => {
    const { server, call, login } = setup();
    const incident = server.incidents.create({ camera: "거실", dueInSec: 30 });
    const staff = ((await (await call("GET", `/incidents/${incident.id}`, { token: await token(login, "TEST-S01") })).json()) as { data: Record<string, unknown> }).data;
    expect(staff).toMatchObject({ id: incident.id, type: "FALL", status: "NOTIFYING_1ST", chain: { step: 1, timer: "READ" } });
    expect(staff.cameras).toHaveLength(1);
    const guardian = ((await (await call("GET", `/incidents/${incident.id}`, { token: await token(login, "TEST-G01") })).json()) as { data: Record<string, unknown> }).data;
    expect(guardian.cameras).toBeUndefined();
    expect(guardian.chain).toBeUndefined();
    expect(guardian.recipient).toMatchObject({ name: "홍○○" });
  });

  it("토큰이 없으면 401, 없는 사건이면 404, 응답은 ErrorResponse 형식", async () => {
    const { server, call, login } = setup();
    const incident = server.incidents.create();
    const noToken = await call("GET", `/incidents/${incident.id}`);
    expect(noToken.status).toBe(ERRORS.AUTH_TOKEN_INVALID.httpStatus);
    const missing = await call("GET", "/incidents/nope", { token: await token(login, "TEST-S01") });
    expect(missing.status).toBe(404);
    expect(ErrorResponse.parse(await missing.json()).error.code).toBe("RESOURCE_NOT_FOUND");
  });

  it("사건 변경은 contracts의 INCIDENT_UPDATED 형식(isNew)으로 내보낸다", async () => {
    const { server } = setup();
    const received: unknown[] = [];
    const off = server.realtime.subscribe((u) => received.push(u));
    const incident = server.incidents.create();
    server.incidents.close(incident.id, "RESOLVED");
    off();
    expect(received).toMatchObject([
      { incidentId: incident.id, status: "NOTIFYING_1ST", step: 1, isNew: true },
      { incidentId: incident.id, status: "RESOLVED", isNew: false },
    ]);
    expect(IncidentUpdatedPayload.parse(received[0])).toBeTruthy();
    expect(server.realtimeSubscribers()).toBe(0);
  });
});

import {
  ActionRequest,
  ActionResponse,
  ContactViewExtensionResponse,
  DashboardItem,
  ERRORS,
  ErrorResponse,
  HomeSummary,
  IncidentAlreadyClosedDetails,
  IncidentDetail,
  IncidentListItem,
  IncidentUpdatedPayload,
  RETRY_AFTER_ERRORS,
} from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { MOCK_ACCOUNTS } from "./fixtures.js";
import { INCIDENT_SCENARIOS } from "./incidentScenarios.js";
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

  it("사건 상세·목록·열람 연장 응답이 contracts의 사건 조회 스키마에 맞는다", async () => {
    const { server, login, call } = setup();
    const { data } = (await (await login("TEST-S01")).json()) as { data: { accessToken: string } };
    const token = data.accessToken;
    const ids = Object.values(INCIDENT_SCENARIOS).map((scenario) => server.incidents.create({ ...scenario, silent: true }).id);
    for (const id of ids) {
      const res = await call("GET", `/incidents/${id}`, { token });
      expect(res.status).toBe(200);
      const parsed = IncidentDetail.safeParse(((await res.json()) as { data: unknown }).data);
      expect(parsed.error?.issues ?? []).toEqual([]);
    }
    const list = (await (await call("GET", "/incidents?limit=100", { token })).json()) as { data: unknown[] };
    expect(list.data.length).toBe(ids.length);
    for (const item of list.data) expect(IncidentListItem.safeParse(item).error?.issues ?? []).toEqual([]);
    const ending = server.incidents.create({ ...INCIDENT_SCENARIOS.actingEnding, silent: true });
    const extended = (await (await call("POST", `/incidents/${ending.id}/contact-view-extensions`, { token })).json()) as { data: unknown };
    expect(ContactViewExtensionResponse.parse(extended.data)).toMatchObject({ extendCount: 1 });
  });

  it("조치 기록의 요청·응답·오류가 contracts 스키마에 맞는다(현장 대응·오탐·119 신고, 같은 요청 ID 다시 보내기, 409·400)", async () => {
    const { server, login, call } = setup();
    const { data } = (await (await login("TEST-S01")).json()) as { data: { accessToken: string } };
    const token = data.accessToken;
    const requests = [
      { clientRequestId: "r-on-site", actionType: "ON_SITE", closeMethod: "VISIT", memo: "방문함" },
      { clientRequestId: "r-false-alarm", actionType: "FALSE_ALARM", closeMethod: "SCREEN_ONLY" },
      { clientRequestId: "r-119", actionType: "CALL_119" },
    ];
    for (const request of requests) {
      expect(ActionRequest.safeParse(request).success).toBe(true);
      const incident = server.incidents.create({ ...INCIDENT_SCENARIOS.active, silent: true });
      const res = await call("POST", `/incidents/${incident.id}/actions`, { token, body: request });
      expect(res.status).toBe(200);
      const first = ActionResponse.parse(((await res.json()) as { data: unknown }).data);
      expect(first).toMatchObject({ incidentId: incident.id, action: { actionType: request.actionType } });

      // 같은 요청 ID를 다시 보내도 같은 모양이고 `action`은 처음 것 그대로입니다.
      const again = ActionResponse.parse(((await (await call("POST", `/incidents/${incident.id}/actions`, { token, body: request })).json()) as { data: unknown }).data);
      expect(again.action).toEqual(first.action);

      // 끝난 사건에 조치를 또 보내면 409이고 `details`가 contracts 모양이다.
      const closed = await call("POST", `/incidents/${incident.id}/actions`, { token, body: { clientRequestId: `${request.clientRequestId}-2`, actionType: "ON_SITE", closeMethod: "VISIT" } });
      expect(closed.status).toBe(ERRORS.INCIDENT_ALREADY_CLOSED.httpStatus);
      const error = ErrorResponse.parse(await closed.json()).error;
      expect(error.code).toBe("INCIDENT_ALREADY_CLOSED");
      expect(error.message).toBe(ERRORS.INCIDENT_ALREADY_CLOSED.message);
      expect(IncidentAlreadyClosedDetails.parse(error.details)).toEqual({ status: first.status });
    }
    const open = server.incidents.create({ ...INCIDENT_SCENARIOS.active, silent: true });
    const invalid = await call("POST", `/incidents/${open.id}/actions`, { token, body: { clientRequestId: "r-bad", actionType: "ON_SITE" } });
    expect(invalid.status).toBe(ERRORS.VALIDATION_FAILED.httpStatus);
    expect(ErrorResponse.parse(await invalid.json()).error.code).toBe("VALIDATION_FAILED");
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

  it("쿠키 방식은 갱신 토큰을 본문에 싣지 않고, 쿠키로 갱신하면 새 갱신 토큰이 쿠키로 오고 유효기간이 늘어난다", async () => {
    let t = new Date("2026-12-08T05:00:00Z").getTime();
    const { login, call } = setup(() => new Date(t));
    const first = (await (await login("TEST-S01")).json()) as { data: { refreshToken: unknown; refreshTokenExpiresAt: string } };
    expect(first.data.refreshToken).toBeNull();
    t += 600_000;
    const refreshed = (await (await call("POST", "/auth/tokens")).json()) as { data: { accessToken: string; refreshTokenExpiresAt: string } };
    expect(refreshed.data.accessToken).toBeTruthy();
    expect(Date.parse(refreshed.data.refreshTokenExpiresAt)).toBeGreaterThan(Date.parse(first.data.refreshTokenExpiresAt));
    expect((refreshed.data as { refreshToken?: unknown }).refreshToken).toBeNull();
  });

  it("본문 방식은 갱신할 때마다 새 갱신 토큰을 받고, 직전 값은 더 쓸 수 없다 (부록 B 329번)", async () => {
    const { server } = setup();
    const post = (path: string, body: unknown) => server.fetch(`/api/v1${path}`, { method: "POST", body: JSON.stringify(body) });
    const first = ((await (await post("/auth/sessions", { loginId: "TEST-S01", password: "x", clientType: "CARE_APP", tokenDelivery: "BODY" })).json()) as { data: { refreshToken: string } }).data.refreshToken;
    const second = ((await (await post("/auth/tokens", { refreshToken: first })).json()) as { data: { refreshToken: string } }).data.refreshToken;
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect((await post("/auth/tokens", { refreshToken: first })).status).toBe(401);
    expect((await post("/auth/tokens", { refreshToken: second })).status).toBe(200);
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

describe("사건 상세 mock: 서버가 정하는 보기 범위(이슈 131)", () => {
  type Detail = { recipient: Record<string, unknown>; myPermissions: { view: string; canAct: boolean; contactViewUntil: string | null; canExtendContactView: boolean }; action: { actedByName: string } | null };
  async function detailOf(setupResult: ReturnType<typeof setup>, id: string, loginId = "TEST-S01") {
    const { call, login } = setupResult;
    const token = ((await (await login(loginId)).json()) as { data: { accessToken: string } }).data.accessToken;
    return ((await (await call("GET", `/incidents/${id}`, { token })).json()) as { data: Detail }).data;
  }

  it("진행 중이면 대응 화면: 주소와 전화번호가 응답에 있고 contactViewUntil은 null", async () => {
    const s = setup();
    const incident = s.server.incidents.create(INCIDENT_SCENARIOS.active);
    const d = await detailOf(s, incident.id);
    expect(d.myPermissions).toMatchObject({ view: "RESPONSE", canAct: true, contactViewUntil: null });
    expect(d.recipient).toMatchObject({ addressDetail: "가상로 1, 101호", phone: "010-0000-0000" });
  });

  it("끝난 사건은 사건 기록: 응답에 상세 주소와 전화번호 필드가 아예 없다", async () => {
    const s = setup();
    const incident = s.server.incidents.create(INCIDENT_SCENARIOS.record);
    const d = await detailOf(s, incident.id);
    expect(d.myPermissions).toMatchObject({ view: "RECORD", canAct: false, contactViewUntil: null });
    expect("addressDetail" in d.recipient).toBe(false);
    expect("phone" in d.recipient).toBe(false);
  });

  it("조치 뒤 대응 중에는 열람 시간(contactViewUntil)이 있고, 시각이 지나면 사건 기록으로 바뀌며 주소가 빠진다", async () => {
    let nowMs = Date.parse("2026-12-08T05:00:00Z");
    const s = setup(() => new Date(nowMs));
    const incident = s.server.incidents.create({ ...INCIDENT_SCENARIOS.acting, contactViewInSec: 600 });
    const during = await detailOf(s, incident.id);
    expect(during.myPermissions.view).toBe("RESPONSE");
    expect(during.myPermissions.contactViewUntil).toBe(new Date(nowMs + 600_000).toISOString());
    expect(during.recipient.addressDetail).toBe("가상로 1, 101호");
    nowMs += 601_000;
    const after = await detailOf(s, incident.id);
    expect(after.myPermissions).toMatchObject({ view: "RECORD", contactViewUntil: null });
    expect("addressDetail" in after.recipient).toBe(false);
  });

  it("주소를 풀지 못한 사건은 addressError가 참이고 상세 주소가 null이다", async () => {
    const s = setup();
    const incident = s.server.incidents.create(INCIDENT_SCENARIOS.addressError);
    expect((await detailOf(s, incident.id)).recipient).toMatchObject({ addressDetail: null, addressError: true });
  });

  it("조치자 이름은 보는 사람 기준이다(다른 담당자가 조치했으면 그 사람 이름)", async () => {
    const s = setup();
    const incident = s.server.incidents.create(INCIDENT_SCENARIOS.otherActed);
    expect((await detailOf(s, incident.id, "TEST-S01")).action!.actedByName).toBe("이○○");
    expect((await detailOf(s, incident.id, "TEST-S02")).action!.actedByName).toBe("김○○");
  });
});

describe("열람 시간 연장 mock (POST /incidents/{id}/contact-view-extensions)", () => {
  async function extend(s: ReturnType<typeof setup>, id: string) {
    const token = ((await (await s.login("TEST-S01")).json()) as { data: { accessToken: string } }).data.accessToken;
    return s.call("POST", `/incidents/${id}/contact-view-extensions`, { token });
  }

  it("조치한 본인이 끝나기 10분 안쪽에 부르면 30분이 늘고, 최대 2번이다", async () => {
    const nowMs = Date.parse("2026-12-08T05:00:00Z");
    const s = setup(() => new Date(nowMs));
    const incident = s.server.incidents.create(INCIDENT_SCENARIOS.actingEnding);
    const first = await extend(s, incident.id);
    expect(first.status).toBe(200);
    expect(((await first.json()) as { data: { contactViewUntil: string } }).data.contactViewUntil).toBe(new Date(nowMs + 38 * 60_000).toISOString());
    s.server.incidents.update(incident.id, { contactViewUntilMs: nowMs + 5 * 60_000 }, { silent: true });
    expect((await extend(s, incident.id)).status).toBe(200);
    s.server.incidents.update(incident.id, { contactViewUntilMs: nowMs + 5 * 60_000 }, { silent: true });
    const third = await extend(s, incident.id);
    expect(ErrorResponse.parse(await third.json()).error.code).toBe("CONTACT_VIEW_EXTEND_NOT_ALLOWED");
  });

  it("끝나기까지 10분이 넘게 남았거나, 다른 담당자가 조치했으면 거절한다", async () => {
    const s = setup();
    const early = s.server.incidents.create(INCIDENT_SCENARIOS.acting);
    expect((await extend(s, early.id)).status).not.toBe(200);
    const other = s.server.incidents.create({ ...INCIDENT_SCENARIOS.otherActed, contactViewInSec: 300 });
    expect((await extend(s, other.id)).status).not.toBe(200);
  });
});

describe("열람 보고 mock (POST /notifications/{id}/events)", () => {
  it("로그인 토큰으로 READ를 받아 기록하고, 형식이 틀리면 거절하며, 토큰이 없으면 401이다", async () => {
    const s = setup();
    const token = ((await (await s.login("TEST-S01")).json()) as { data: { accessToken: string } }).data.accessToken;
    const body = { status: "READ", occurredAt: "2026-12-08T05:00:00Z" };
    expect((await s.call("POST", "/notifications/n1/events", { body })).status).toBe(401);
    expect((await s.call("POST", "/notifications/n1/events", { body, token })).status).toBe(200);
    expect(s.server.notificationEvents).toEqual([{ notificationId: "n1", status: "READ" }]);
    expect((await s.call("POST", "/notifications/n1/events", { body: { status: "NOPE" }, token })).status).toBe(400);
  });

  it("failNextNotificationEvents: 정해 둔 횟수만큼 500을 돌려준 뒤 다시 받는다", async () => {
    const s = setup();
    const token = ((await (await s.login("TEST-S01")).json()) as { data: { accessToken: string } }).data.accessToken;
    const body = { status: "READ", occurredAt: "2026-12-08T05:00:00Z" };
    s.server.failNextNotificationEvents(1);
    expect((await s.call("POST", "/notifications/n1/events", { body, token })).status).toBe(500);
    expect((await s.call("POST", "/notifications/n1/events", { body, token })).status).toBe(200);
  });
});


describe("조치 기록 API(POST /incidents/{id}/actions)", () => {
  async function ready(loginId = "TEST-S01", init = INCIDENT_SCENARIOS.active as Parameters<ReturnType<typeof setup>["server"]["incidents"]["create"]>[0]) {
    const env = setup();
    const { data } = (await (await env.login(loginId)).json()) as { data: { accessToken: string } };
    const incident = env.server.incidents.create({ silent: true, ...init });
    const act = (body: unknown) => env.call("POST", `/incidents/${incident.id}/actions`, { token: data.accessToken, body });
    return { ...env, incident, act, token: data.accessToken };
  }
  const base = { clientRequestId: "req-1", actionType: "ON_SITE", closeMethod: "VISIT" } as const;

  it("현장 대응은 종료되고(RESOLVED) 조치가 한 건 기록된다. 응답은 명세 3-2 모양이다", async () => {
    const { act, incident, server } = await ready();
    const res = await act({ ...base, memo: "방문 중" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { incidentId: string; status: string; action: { actionType: string; actedBy: string } } };
    expect(body.data).toMatchObject({ incidentId: incident.id, status: "RESOLVED", action: { actionType: "ON_SITE" } });
    expect(server.actions).toEqual([{ clientRequestId: "req-1", incidentId: incident.id, actionType: "ON_SITE", closeMethod: "VISIT", memo: "방문 중" }]);
  });

  it("오탐은 DISMISSED, 119 신고는 종료 수단 없이 받아 RESOLVED이고 모의 119 접수가 한 건 생긴다", async () => {
    const a = await ready("TEST-S01", INCIDENT_SCENARIOS.active);
    const falseAlarm = (await (await a.act({ clientRequestId: "r1", actionType: "FALSE_ALARM", closeMethod: "PHONE" })).json()) as { data: { status: string } };
    expect(falseAlarm.data.status).toBe("DISMISSED");
    const b = await ready("TEST-S01", INCIDENT_SCENARIOS.active);
    const call = (await (await b.act({ clientRequestId: "r2", actionType: "CALL_119" })).json()) as { data: { status: string } };
    expect(call.data.status).toBe("RESOLVED");
    expect(b.server.actions[0]).toMatchObject({ actionType: "CALL_119", closeMethod: "CALL_119" });
    expect(b.server.calls119).toEqual([b.incident.id]);
  });

  it("같은 요청 ID로 두 번 보내면 처음 결과를 그대로 돌려주고 조치는 한 건만 남는다", async () => {
    const { act, server } = await ready();
    const first = await (await act(base)).json();
    const second = await (await act(base)).json();
    expect(second).toMatchObject({ data: (first as { data: unknown }).data });
    expect(server.actions).toHaveLength(1);
    expect(server.actionAttempts).toHaveLength(2);
  });

  it("응답을 잃은 실패(기록은 됨)와 기록 전 실패 모두, 같은 요청 ID로 다시 보내면 한 건이다", async () => {
    for (const recorded of [true, false]) {
      const { act, server } = await ready();
      server.failNextActions(1, { recorded });
      expect((await act(base)).status).toBe(500);
      expect(server.actions).toHaveLength(recorded ? 1 : 0);
      expect((await act(base)).status).toBe(200);
      expect(server.actions).toHaveLength(1);
    }
  });

  it("종료 수단 없는 오탐·현장 대응은 400(VALIDATION_FAILED)이고 기록되지 않는다", async () => {
    const { act, server } = await ready();
    for (const actionType of ["ON_SITE", "FALSE_ALARM"]) {
      const res = await act({ clientRequestId: `r-${actionType}`, actionType });
      expect(res.status).toBe(400);
      expect(ErrorResponse.parse(await res.json()).error.code).toBe("VALIDATION_FAILED");
    }
    expect(server.actions).toHaveLength(0);
  });

  it("끝난 사건에 현장 대응·오탐을 보내면 409(INCIDENT_ALREADY_CLOSED)이고 details.status가 현재 상태다", async () => {
    const { act, incident, server } = await ready();
    await act(base);
    const res = await act({ clientRequestId: "r-other", actionType: "FALSE_ALARM", closeMethod: "PHONE" });
    expect(res.status).toBe(409);
    const error = ErrorResponse.parse(await res.json()).error;
    expect(error.code).toBe("INCIDENT_ALREADY_CLOSED");
    expect(error.details).toEqual({ status: "RESOLVED" });
    expect(server.actions).toHaveLength(1);
    expect(incident.status).toBe("RESOLVED");
  });

  it("119 신고에 종료 수단을 보내면 400이다(서버와 같게). 메모가 200자를 넘어도 400이다", async () => {
    const { act, server } = await ready();
    const withMethod = await act({ clientRequestId: "r-1", actionType: "CALL_119", closeMethod: "PHONE" });
    expect(withMethod.status).toBe(400);
    expect(ErrorResponse.parse(await withMethod.json()).error.code).toBe("VALIDATION_FAILED");
    expect((await act({ ...base, clientRequestId: "r-2", memo: "가".repeat(201) })).status).toBe(400);
    expect(server.actions).toHaveLength(0);
  });

  it("같은 요청 ID를 다시 보내면 action은 처음 것이고 status는 지금 사건 상태다(그 사이 119 신고로 바뀌어도 같은 조치 ID)", async () => {
    const env = await ready();
    const first = (await (await env.act(base)).json()) as { data: { status: string; action: { id: string; actionType: string } } };
    expect(first.data.status).toBe("RESOLVED");
    env.incident.status = "DISMISSED";
    const again = (await (await env.act(base)).json()) as { data: { status: string; action: { id: string; actionType: string } } };
    expect(again.data.action).toEqual(first.data.action);
    expect(again.data.status).toBe("DISMISSED");
    expect(env.server.actions).toHaveLength(1);
  });

  it("다른 사람이나 다른 사건이 쓴 요청 ID는 400이다", async () => {
    const env = await ready();
    expect((await env.act(base)).status).toBe(200);
    const other = env.server.incidents.create({ silent: true, ...INCIDENT_SCENARIOS.active });
    const res = await env.call("POST", `/incidents/${other.id}/actions`, { token: env.token, body: base });
    expect(res.status).toBe(400);
    expect(ErrorResponse.parse(await res.json()).error.code).toBe("VALIDATION_FAILED");
    expect(env.server.actions).toHaveLength(1);
  });

  it("ESCALATED_119에서 119 신고는 403(details.status), 현장 대응·오탐은 둘 다 RESOLVED다", async () => {
    const call = await ready("TEST-S01", INCIDENT_SCENARIOS.callAccepted);
    const res = await call.act({ clientRequestId: "r-119", actionType: "CALL_119" });
    expect(res.status).toBe(403);
    const error = ErrorResponse.parse(await res.json()).error;
    expect(error.code).toBe("INCIDENT_ACTION_NOT_ALLOWED");
    expect(error.details).toEqual({ status: "ESCALATED_119" });
    expect(call.server.actions).toHaveLength(0);
    for (const request of [base, { clientRequestId: "r-fa", actionType: "FALSE_ALARM", closeMethod: "PHONE" }] as const) {
      const env = await ready("TEST-S01", INCIDENT_SCENARIOS.callAccepted);
      const done = (await (await env.act(request)).json()) as { data: { status: string } };
      expect(done.data.status).toBe("RESOLVED");
    }
  });

  it("RECOVERY_PENDING의 확인하고 끝내기: VISIT은 현장 대응, PHONE·SCREEN_ONLY는 오탐만 받고 어긋나면 400이다", async () => {
    for (const [actionType, closeMethod, status, expected] of [
      ["ON_SITE", "VISIT", 200, "RESOLVED"],
      ["FALSE_ALARM", "PHONE", 200, "DISMISSED"],
      ["FALSE_ALARM", "SCREEN_ONLY", 200, "DISMISSED"],
      ["ON_SITE", "PHONE", 400, null],
      ["ON_SITE", "SCREEN_ONLY", 400, null],
      ["FALSE_ALARM", "VISIT", 400, null],
    ] as const) {
      const env = await ready("TEST-S01", INCIDENT_SCENARIOS.recovery);
      const res = await env.act({ clientRequestId: `r-${actionType}-${closeMethod}`, actionType, closeMethod });
      expect(res.status, `${actionType}+${closeMethod}`).toBe(status);
      if (expected) expect(((await res.json()) as { data: { status: string } }).data.status).toBe(expected);
      else expect(env.server.actions).toHaveLength(0);
    }
  });

  it("보호자는 403 AUTH_ROLE_FORBIDDEN이고, 1·2차가 아닌 담당자는 403 INCIDENT_ACTION_NOT_ALLOWED다", async () => {
    // 관리자는 care-app에 로그인되지 않아(`AUTH_ROLE_FORBIDDEN`) 보호자만 확인합니다.
    const guardian = await ready("TEST-G01");
    const forbidden = await guardian.act(base);
    expect(forbidden.status).toBe(403);
    expect(ErrorResponse.parse(await forbidden.json()).error.code).toBe("AUTH_ROLE_FORBIDDEN");
    const viewer = await ready("TEST-S01", INCIDENT_SCENARIOS.viewOnly);
    const res = await viewer.act(base);
    expect(res.status).toBe(403);
    expect(ErrorResponse.parse(await res.json()).error.code).toBe("INCIDENT_ACTION_NOT_ALLOWED");
    expect(viewer.server.actions).toHaveLength(0);
  });

  it("현장 대응으로 끝난 사건에서 119 신고를 누르면 조치가 119 신고로 바뀌고 모의 119 접수가 한 건 생긴다", async () => {
    const { act, server, incident } = await ready("TEST-S01", INCIDENT_SCENARIOS.otherActed);
    const res = await act({ clientRequestId: "r-119", actionType: "CALL_119" });
    expect(res.status).toBe(200);
    expect(incident.action?.actionType).toBe("CALL_119");
    expect(server.calls119).toEqual([incident.id]);
  });

  it("오탐으로 끝난 뒤 119 신고를 누를 수 있는 시간 안이면 RESOLVED·119 신고가 되고, 지나면 409다", async () => {
    const inside = await ready("TEST-S01", INCIDENT_SCENARIOS.falseAlarmByOther);
    const ok = await inside.act({ clientRequestId: "r-119", actionType: "CALL_119" });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { data: { status: string } }).data.status).toBe("RESOLVED");
    const outside = await ready("TEST-S01", INCIDENT_SCENARIOS.falseAlarm);
    const late = await outside.act({ clientRequestId: "r-119", actionType: "CALL_119" });
    expect(late.status).toBe(409);
  });

  it("낮은 쪽으로는 바꾸지 않는다: 119 신고로 끝난 사건에 현장 대응·오탐·119 신고를 다시 보내면 409다", async () => {
    const { act } = await ready();
    await act({ clientRequestId: "r-119", actionType: "CALL_119" });
    for (const [i, body] of [
      { actionType: "ON_SITE", closeMethod: "VISIT" },
      { actionType: "FALSE_ALARM", closeMethod: "PHONE" },
      { actionType: "CALL_119" },
    ].entries()) {
      expect((await act({ clientRequestId: `again-${i}`, ...body })).status).toBe(409);
    }
  });
});

describe("사건 목록 mock (GET /incidents)", () => {
  type Page = { data: Array<{ id: string; status: string; type: string; myPermissions: { view: string; contactViewUntil: string | null } } & Record<string, unknown>>; meta: { nextCursor: string | null } };
  async function ready(loginId = "TEST-S01") {
    const s = setup();
    const token = ((await (await s.login(loginId, "BODY")).json()) as { data: { accessToken: string } }).data.accessToken;
    const list = async (query = "", as = token) => {
      const res = await s.call("GET", `/incidents${query}`, { token: as });
      return { res, page: (res.status === 200 ? await res.json() : null) as Page | null };
    };
    return { ...s, token, list };
  }

  it("토큰이 없으면 401, 보호자는 403, 범위를 벗어난 limit·깨진 cursor는 400이다", async () => {
    const { call, login, list, token } = await ready();
    expect((await call("GET", "/incidents")).status).toBe(401);
    const guardianToken = ((await (await login("TEST-G01", "BODY")).json()) as { data: { accessToken: string } }).data.accessToken;
    expect((await list("", guardianToken)).res.status).toBe(403);
    expect((await list("?limit=0", token)).res.status).toBe(400);
    expect((await list("?limit=101", token)).res.status).toBe(400);
    expect((await list("?cursor=***", token)).res.status).toBe(400);
  });

  it("배정되지 않은 대상자의 사건은 내주지 않고, 줄에는 상세 주소와 전화번호가 없다", async () => {
    const { server, list } = await ready();
    server.incidents.create({ ...INCIDENT_SCENARIOS.active, silent: true });
    server.incidents.create({ ...INCIDENT_SCENARIOS.active, silent: true, isAssigned: false });
    const { page } = await list();
    expect(page!.data).toHaveLength(1);
    expect(JSON.stringify(page)).not.toMatch(/address|phone|가상로|010-/);
  });

  it("진행 중, 대응 중, 지난 사건 순으로 주고, 20건씩 끊어 커서로 이어 받으면 겹치거나 빠지는 줄이 없다", async () => {
    const { server, list } = await ready();
    const made = [
      ...Array.from({ length: 30 }, (_, i) => server.incidents.create({ ...INCIDENT_SCENARIOS.record, silent: true, detectedAgoSec: 3600 + i * 60 }).id),
      server.incidents.create({ ...INCIDENT_SCENARIOS.active, silent: true }).id,
    ];
    const first = (await list("?limit=20")).page!;
    expect(first.data).toHaveLength(20);
    expect(first.meta.nextCursor).toBeTruthy();
    expect(first.data[0]!.id).toBe(made[30]); // 진행 중이 맨 위
    // 쪽 사이에 새 사건이 끼어도, 이미 받은 줄이 다시 오지 않는다
    server.incidents.create({ ...INCIDENT_SCENARIOS.record, silent: true, detectedAgoSec: 30 });
    const second = (await list(`?limit=20&cursor=${encodeURIComponent(first.meta.nextCursor!)}`)).page!;
    expect(second.meta.nextCursor).toBeNull();
    const ids = [...first.data, ...second.data].map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => made.includes(id)).sort()).toEqual([...made].sort()); // 처음부터 있던 31건은 하나도 빠지지 않음
  });

  it("상태·종류·기간·대상자로 거른다", async () => {
    const { server, list } = await ready();
    const recipientId = "10000000-0000-4000-8000-000000000001";
    server.incidents.create({ ...INCIDENT_SCENARIOS.record, silent: true, recipientId, detectedAgoSec: 3600 });
    server.incidents.create({ ...INCIDENT_SCENARIOS.falseAlarm, silent: true, detectedAgoSec: 2 * 3600 });
    server.incidents.create({ ...INCIDENT_SCENARIOS.record, silent: true, type: "HELP_REQUEST", detectedAgoSec: 40 * 24 * 3600 });
    const count = async (query: string) => (await list(query)).page!.data.length;
    expect(await count("?status=DISMISSED")).toBe(1);
    expect(await count("?status=RESOLVED&status=DISMISSED")).toBe(3);
    expect(await count("?type=HELP_REQUEST")).toBe(1);
    expect(await count(`?recipientId=${recipientId}`)).toBe(1);
    expect(await count(`?from=${encodeURIComponent("2026-12-01T00:00:00+09:00")}`)).toBe(2);
  });

  it("대응 중 줄에는 서버가 정한 열람 시각이 있고, 끝난 일반 사건에는 없다(대응 화면 여부는 서버가 정한다)", async () => {
    const { server, list } = await ready();
    server.incidents.create({ ...INCIDENT_SCENARIOS.acting, silent: true });
    server.incidents.create({ ...INCIDENT_SCENARIOS.record, silent: true });
    const { page } = await list();
    const [responding, past] = page!.data;
    expect(responding!.myPermissions.view).toBe("RESPONSE");
    expect(responding!.myPermissions.contactViewUntil).toBeTruthy();
    expect(past!.myPermissions).toEqual({ view: "RECORD", contactViewUntil: null });
  });
});

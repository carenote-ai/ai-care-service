import { describe, expect, it } from "vitest";
import type { FetchLike } from "./api.js";
import { HELP_CALL_WATCH_SEC, HELP_CANCEL_AFTER_SEC, SIMULATOR_APP_VERSION } from "./defaults.js";
import { HELP_SCENARIOS, runHelpRequestScenario } from "./help-request.js";
import { createPhoneApiClient, parsePhoneStateResponse } from "./phone-api.js";
import type { Clock } from "./scenarios.js";

// 가짜 HTTP 서버로 도움 요청 각본을 돌립니다(#170). 가짜 서버는 서버의 취소 유예(5초)와 119 접수를 흉내 냅니다:
// 유예 안의 취소는 받고, 유예가 지나면 `me`의 접수 결과가 `ACCEPTED`가 됩니다.

const TOKEN = "test-recipient-phone-token-value";
const API_URL = "http://localhost:3000";
const INCIDENT_ID = "70000000-0000-4000-8000-0000000000bb";
const GRACE_MS = 5000;

function fakeClock(): Clock & { elapsedMs(): number } {
  let elapsed = 0;
  const base = Date.parse("2026-12-18T10:00:00+09:00");
  return {
    now: () => new Date(base + elapsed),
    sleep: async (ms) => {
      elapsed += ms;
      await Promise.resolve();
    },
    elapsedMs: () => elapsed,
  };
}

class FakeHelpServer {
  readonly requests: Array<{ method: string; url: string; headers: Record<string, string>; body: unknown }> = [];
  createdAtMs: number | null = null;
  cancelledAtMs: number | null = null;
  /** 유예가 지난 뒤 접수 결과가 나오기까지 걸리는 시간(ms). null이면 끝내 나오지 않음 */
  acceptAfterMs: number | null = 2000;
  helpStatus = 201;
  helpBody: unknown = null;

  constructor(private readonly clock: Clock) {}

  private now = () => this.clock.now().getTime();
  private reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });

  readonly fetch: FetchLike = async (input, init) => {
    this.requests.push({ method: init.method, url: input, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.headers["X-App-Version"]).toBe(SIMULATOR_APP_VERSION);
    if (init.method === "POST" && input === `${API_URL}/api/v1/help-requests`) {
      this.createdAtMs = this.now();
      return this.reply(this.helpStatus, this.helpBody ?? { data: { incidentId: INCIDENT_ID, status: "ESCALATED_119", isMerged: false, cancelDeadlineAt: new Date(this.now() + GRACE_MS).toISOString() }, meta: {} });
    }
    if (init.method === "POST" && input === `${API_URL}/api/v1/help-requests/${INCIDENT_ID}/cancellation`) {
      if (this.createdAtMs === null || this.now() - this.createdAtMs >= GRACE_MS) {
        return this.reply(409, { error: { code: "HELP_REQUEST_NOT_CANCELLABLE" } });
      }
      this.cancelledAtMs = this.now();
      return this.reply(200, { data: { incidentId: INCIDENT_ID, status: "DISMISSED", closeMethod: "SELF_CONFIRM" }, meta: {} });
    }
    if (init.method === "GET" && input === `${API_URL}/api/v1/recipient-devices/me`) {
      const created = this.createdAtMs;
      const isOpen = created !== null && this.cancelledAtMs === null;
      const passed = created === null ? 0 : this.now() - created;
      const isAccepted = this.acceptAfterMs !== null && passed >= GRACE_MS + this.acceptAfterMs;
      const helpRequest = isOpen
        ? { incidentId: INCIDENT_ID, status: "ESCALATED_119", cancelRemainingSec: passed < GRACE_MS ? Math.ceil((GRACE_MS - passed) / 1000) : null, callResult: isAccepted ? "ACCEPTED" : "PENDING" }
        : null;
      return this.reply(200, { data: { recipientDeviceId: "p", status: "ACTIVE", registeredAt: "x", serverTime: "x", helpRequest, selfCheck: null }, meta: {} });
    }
    throw new Error(`예상하지 못한 요청: ${init.method} ${input}`);
  };
}

const setup = () => {
  const clock = fakeClock();
  const server = new FakeHelpServer(clock);
  const lines: string[] = [];
  const api = createPhoneApiClient({ baseUrl: `${API_URL}/`, token: TOKEN, fetch: server.fetch });
  return { clock, server, lines, deps: { api, clock, log: (line: string) => void lines.push(line) } };
};

describe("도움 요청 각본 (#170)", () => {
  it("call: 요청 뒤 취소하지 않고, 유예(5초)가 지난 뒤 접수 결과 ACCEPTED를 본다", async () => {
    const { clock, server, lines, deps } = setup();
    const result = await runHelpRequestScenario(deps, { scenario: HELP_SCENARIOS.call, clientRequestId: "00000000-0000-4000-8000-0000000000c1" });
    expect(result).toEqual({ incidentId: INCIDENT_ID, outcome: "CALL_ACCEPTED" });
    expect(server.requests[0]).toMatchObject({ method: "POST", body: { clientRequestId: "00000000-0000-4000-8000-0000000000c1" } });
    expect(server.requests.some((r) => r.url.endsWith("/cancellation"))).toBe(false);
    expect(clock.elapsedMs()).toBeGreaterThanOrEqual(GRACE_MS);
    expect(lines.join("\n")).not.toContain(TOKEN);
  });

  it("call: 접수 결과가 끝내 나오지 않으면 정해진 시간 뒤 CALL_PENDING으로 멈춘다", async () => {
    const { clock, server, deps } = setup();
    server.acceptAfterMs = null;
    const result = await runHelpRequestScenario(deps, { scenario: HELP_SCENARIOS.call });
    expect(result.outcome).toBe("CALL_PENDING");
    expect(clock.elapsedMs()).toBeLessThanOrEqual(GRACE_MS + HELP_CALL_WATCH_SEC * 1000 + 1000);
  });

  it("cancel: 유예 안에 취소해 사건이 DISMISSED로 끝나고 119를 기다리지 않는다", async () => {
    const { clock, server, deps } = setup();
    const result = await runHelpRequestScenario(deps, { scenario: HELP_SCENARIOS.cancel });
    expect(result).toEqual({ incidentId: INCIDENT_ID, outcome: "CANCELLED" });
    expect(server.cancelledAtMs! - server.createdAtMs!).toBe(HELP_CANCEL_AFTER_SEC * 1000);
    expect(HELP_CANCEL_AFTER_SEC * 1000).toBeLessThan(GRACE_MS);
    expect(server.requests.filter((r) => r.method === "GET")).toHaveLength(0);
    expect(clock.elapsedMs()).toBe(HELP_CANCEL_AFTER_SEC * 1000);
  });

  it("요청이 거절되면(429 등) REJECTED이고 더 보내지 않는다", async () => {
    const { server, lines, deps } = setup();
    server.helpStatus = 429;
    server.helpBody = { error: { code: "HELP_REQUEST_LIMITED" } };
    const result = await runHelpRequestScenario(deps, { scenario: HELP_SCENARIOS.cancel });
    expect(result).toEqual({ incidentId: null, outcome: "REJECTED" });
    expect(server.requests).toHaveLength(1);
    expect(lines.join("\n")).toContain("HELP_REQUEST_LIMITED");
  });

  it("진행 중 사건에 합쳐지면 취소하지 않고 MERGED로 끝난다", async () => {
    const { server, deps } = setup();
    server.helpStatus = 200;
    server.helpBody = { data: { incidentId: INCIDENT_ID, status: "ESCALATED_119", isMerged: true, cancelDeadlineAt: null }, meta: {} };
    const result = await runHelpRequestScenario(deps, { scenario: HELP_SCENARIOS.cancel });
    expect(result.outcome).toBe("MERGED");
    expect(server.requests).toHaveLength(1);
  });

  it("me 응답을 읽는다: 도움 요청이 없거나 형식이 다르면 null", () => {
    expect(parsePhoneStateResponse(200, JSON.stringify({ data: { helpRequest: null, selfCheck: { incidentId: "a", requestedAt: "b" } } }))).toMatchObject({ isOk: true, helpRequest: null, hasSelfCheck: true });
    expect(parsePhoneStateResponse(401, JSON.stringify({ error: { code: "DEVICE_TOKEN_REVOKED" } }))).toMatchObject({ isOk: false, errorCode: "DEVICE_TOKEN_REVOKED" });
    expect(parsePhoneStateResponse(200, "not json")).toMatchObject({ isOk: false, helpRequest: null });
  });
});

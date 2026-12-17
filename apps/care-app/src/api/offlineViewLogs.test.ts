import { describe, expect, it } from "vitest";
import { createHttp, NetworkError } from "./client.js";
import { recordOfflineViewLog } from "./offlineViewLogs.js";

const body = { eventId: "00000000-0000-4000-8000-000000000001", incidentId: "55555555-5555-4555-8555-555555555555", recipientId: "11111111-1111-4111-8111-111111111111", viewedAt: "2026-12-17T03:00:00.000Z" };

function httpReturning(data: unknown, seen: { method?: string; path?: string; body?: unknown } = {}) {
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.method = init?.method;
    seen.path = String(input);
    seen.body = init?.body ? JSON.parse(String(init.body)) : undefined;
    return new Response(JSON.stringify({ data, meta: { traceId: "t" } }), { status: 200 });
  }) as typeof fetch;
  return createHttp({ baseUrl: "/api/v1", fetch: fetchImpl, appVersion: "0.0.0" });
}

describe("recordOfflineViewLog", () => {
  it("POST /offline-view-logs로 본문을 보내고 응답을 돌려준다", async () => {
    const seen: { method?: string; path?: string; body?: unknown } = {};
    const result = await recordOfflineViewLog(httpReturning({ eventId: body.eventId, isDuplicate: true }, seen), body);
    expect(result).toEqual({ eventId: body.eventId, isDuplicate: true });
    expect(seen.method).toBe("POST");
    expect(seen.path).toBe("/api/v1/offline-view-logs");
    expect(seen.body).toEqual(body);
  });

  it("형식이 맞지 않는 응답은 오류로 던진다", async () => {
    await expect(recordOfflineViewLog(httpReturning({ nope: 1 }), body)).rejects.toBeInstanceOf(NetworkError);
  });
});

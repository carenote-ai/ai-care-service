import { describe, expect, it, vi } from "vitest";
import { createAuthApi } from "./auth";
import { createHttp } from "./client";

const ok = (data: unknown) => new Response(JSON.stringify({ data, meta: { traceId: "t" } }), { status: 200 });

describe("토큰 갱신 요청", () => {
  it("keepalive로 보내 새로고침·뒤로가기에도 바뀐 갱신 토큰 쿠키를 받는다", async () => {
    const fetchImpl = vi.fn(async () => ok({ accessToken: "a", accessTokenExpiresAt: "2026-12-21T00:00:00.000Z", refreshToken: null, refreshTokenExpiresAt: "2027-01-20T00:00:00.000Z" }));
    const anon = createHttp({ baseUrl: "/api/v1", fetch: fetchImpl as unknown as typeof fetch });
    await createAuthApi({ anon, authed: anon }).refreshTokens();
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/auth/tokens");
    expect(init).toMatchObject({ method: "POST", keepalive: true, credentials: "include", body: undefined });
  });

  it("다른 요청은 keepalive를 쓰지 않는다", async () => {
    const fetchImpl = vi.fn(async () => ok(null));
    await createHttp({ baseUrl: "/api/v1", fetch: fetchImpl as unknown as typeof fetch }).request("GET", "/users/me");
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.keepalive).toBeUndefined();
  });
});

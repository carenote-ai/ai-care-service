import { describe, expect, it, vi } from "vitest";
import { ErrorResponse } from "@ai-care/contracts";
import { refreshTokens } from "./auth.js";
import { ApiError, NetworkError, createHttp, type SessionPort } from "./client.js";

const config = (fetchImpl: typeof fetch) => ({ baseUrl: "/api/v1", fetch: fetchImpl, appVersion: "1.2.3" });
const ok = (data: unknown) => new Response(JSON.stringify({ data, meta: { traceId: "t" } }), { status: 200 });
const err = (status: number, code: string, details: unknown = null) =>
  new Response(JSON.stringify({ error: { code, message: "m", details, traceId: "t" } }), { status });

function session(overrides: Partial<SessionPort> = {}): SessionPort & { lost: ReturnType<typeof vi.fn> } {
  const lost = vi.fn();
  return { getAccessToken: () => "token-1", refreshAccessToken: async () => false, handleSessionLost: lost, lost, ...overrides };
}

describe("createHttp", () => {
  it("응답 봉투의 data를 돌려주고, 경로 앞에 baseUrl을, 헤더에 앱 버전·위조 대책·토큰을 싣는다", async () => {
    const fetchImpl = vi.fn(async () => ok({ hello: "world" }));
    const http = createHttp(config(fetchImpl as unknown as typeof fetch), session());
    await expect(http.request("GET", "/users/me")).resolves.toEqual({ hello: "world" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/users/me");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-App-Version"]).toBe("1.2.3");
    expect(headers["X-Requested-With"]).toBe("carenote-web");
    expect(headers.Authorization).toBe("Bearer token-1");
  });

  it("세션이 없는 호출(로그인·갱신)은 Authorization을 싣지 않는다", async () => {
    const fetchImpl = vi.fn(async () => ok(null));
    await createHttp(config(fetchImpl as unknown as typeof fetch)).request("POST", "/auth/sessions", { body: { a: 1 } });
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(init.body).toBe('{"a":1}');
  });

  it("토큰 갱신은 keepalive로 보내 새로고침·뒤로가기에도 바뀐 갱신 토큰 쿠키를 받는다(쿠키·본문 방식 모두)", async () => {
    const fetchImpl = vi.fn(async () => ok({ accessToken: "a", accessTokenExpiresAt: "x", refreshToken: null, refreshTokenExpiresAt: "y" }));
    const http = createHttp(config(fetchImpl as unknown as typeof fetch));
    await refreshTokens(http, null);
    await refreshTokens(http, "rt-1");
    const [, cookieInit] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    const [, bodyInit] = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
    expect(cookieInit).toMatchObject({ keepalive: true, credentials: "include", body: undefined });
    expect(bodyInit).toMatchObject({ keepalive: true, body: '{"refreshToken":"rt-1"}' });
  });

  it("다른 요청은 keepalive를 쓰지 않는다", async () => {
    const fetchImpl = vi.fn(async () => ok(null));
    await createHttp(config(fetchImpl as unknown as typeof fetch), session()).request("GET", "/users/me");
    const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.keepalive).toBeUndefined();
  });

  it("오류 응답은 contracts의 오류 형식으로 읽어 ApiError로 던진다", async () => {
    const body = { error: { code: "AUTH_LOGIN_LOCKED", message: "잠김", details: { retryAfterSec: 60 }, traceId: "t" } };
    expect(ErrorResponse.safeParse(body).success).toBe(true);
    const http = createHttp(config((async () => new Response(JSON.stringify(body), { status: 429 })) as typeof fetch));
    const error = await http.request("POST", "/auth/sessions").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: "AUTH_LOGIN_LOCKED", status: 429, details: { retryAfterSec: 60 } });
  });

  it("형식을 모르는 오류 응답은 INTERNAL_ERROR로 던진다", async () => {
    const http = createHttp(config((async () => new Response("<html>", { status: 502 })) as typeof fetch));
    await expect(http.request("GET", "/x")).rejects.toMatchObject({ code: "INTERNAL_ERROR", status: 502 });
  });

  it("본문이 없는 성공(204)은 null을 돌려준다 (이슈 958, 보호자 연결 끊기·초대 코드 취소)", async () => {
    const http = createHttp(config((async () => new Response(null, { status: 204 })) as typeof fetch), session());
    expect(await http.request("DELETE", "/guardians/x")).toBeNull();
  });

  it("서버에 닿지 못하면 NetworkError", async () => {
    const http = createHttp(
      config((async () => {
        throw new TypeError("failed");
      }) as typeof fetch),
    );
    await expect(http.request("GET", "/x")).rejects.toBeInstanceOf(NetworkError);
  });

  it("401 AUTH_TOKEN_EXPIRED이면 한 번 갱신하고 원래 요청을 새 토큰으로 다시 보낸다", async () => {
    let token = "old";
    const calls: string[] = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const auth = (init.headers as Record<string, string>).Authorization;
      calls.push(auth ?? "");
      return auth === "Bearer old" ? err(401, "AUTH_TOKEN_EXPIRED") : ok({ done: true });
    }) as unknown as typeof fetch;
    const s = session({
      getAccessToken: () => token,
      refreshAccessToken: async () => {
        token = "new";
        return true;
      },
    });
    await expect(createHttp(config(fetchImpl), s).request("GET", "/users/me")).resolves.toEqual({ done: true });
    expect(calls).toEqual(["Bearer old", "Bearer new"]);
    expect(s.lost).not.toHaveBeenCalled();
  });

  it("갱신도 실패하면 로그인이 풀린 것으로 알리고 오류를 던진다", async () => {
    const s = session();
    const http = createHttp(config((async () => err(401, "AUTH_TOKEN_EXPIRED")) as unknown as typeof fetch), s);
    await expect(http.request("GET", "/users/me")).rejects.toMatchObject({ code: "AUTH_TOKEN_EXPIRED" });
    expect(s.lost).toHaveBeenCalledTimes(1);
  });

  it("갱신해도 또 401이면 무한히 되풀이하지 않고 한 번만 다시 보낸다", async () => {
    const fetchImpl = vi.fn(async () => err(401, "AUTH_TOKEN_EXPIRED"));
    const s = session({ refreshAccessToken: async () => true });
    await expect(createHttp(config(fetchImpl as unknown as typeof fetch), s).request("GET", "/x")).rejects.toBeInstanceOf(ApiError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(s.lost).toHaveBeenCalledTimes(1);
  });

  it("401 AUTH_TOKEN_INVALID는 갱신을 시도하지 않고 바로 로그인이 풀린 것으로 본다", async () => {
    const refresh = vi.fn(async () => true);
    const s = session({ refreshAccessToken: refresh });
    await expect(createHttp(config((async () => err(401, "AUTH_TOKEN_INVALID")) as unknown as typeof fetch), s).request("GET", "/x")).rejects.toBeInstanceOf(ApiError);
    expect(refresh).not.toHaveBeenCalled();
    expect(s.lost).toHaveBeenCalledTimes(1);
  });

  it("403은 로그인이 풀린 것이 아니다", async () => {
    const s = session();
    await expect(createHttp(config((async () => err(403, "AUTH_ROLE_FORBIDDEN")) as unknown as typeof fetch), s).request("GET", "/x")).rejects.toMatchObject({ status: 403 });
    expect(s.lost).not.toHaveBeenCalled();
  });

  it("앱 버전을 거절한 403(CLIENT_VERSION_UNSUPPORTED)은 상세를 알리고 그래도 ApiError로 던진다", async () => {
    const onVersionUnsupported = vi.fn();
    const details = { currentVersion: "0.1.0", requiredVersion: "0.2.0", reason: null };
    const http = createHttp({ ...config((async () => err(403, "CLIENT_VERSION_UNSUPPORTED", details)) as typeof fetch), onVersionUnsupported });
    await expect(http.request("GET", "/users/me")).rejects.toMatchObject({ code: "CLIENT_VERSION_UNSUPPORTED", status: 403 });
    expect(onVersionUnsupported).toHaveBeenCalledWith(details);
  });

  it("상세 모양이 틀리거나 다른 403이면 알리지 않는다", async () => {
    const onVersionUnsupported = vi.fn();
    const broken = createHttp({ ...config((async () => err(403, "CLIENT_VERSION_UNSUPPORTED", { x: 1 })) as typeof fetch), onVersionUnsupported });
    await broken.request("GET", "/x").catch(() => undefined);
    const other = createHttp({ ...config((async () => err(403, "AUTH_ROLE_FORBIDDEN")) as typeof fetch), onVersionUnsupported });
    await other.request("GET", "/x").catch(() => undefined);
    expect(onVersionUnsupported).not.toHaveBeenCalled();
  });
});


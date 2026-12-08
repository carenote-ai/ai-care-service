import { describe, expect, it } from "vitest";
import { createFcmHttpClient, type FcmMessage } from "./fcm-dispatcher.js";

// FCM HTTP v1 클라이언트 시험. 가짜 fetch만 씁니다(실제 FCM·구글 인증 호출 없음).

const message: FcmMessage = { token: "tok-secret-value", data: { notificationId: "n1" }, android: { priority: "HIGH", ttl: "60s" } };
const deps = { getAccessToken: async () => "access-secret", getProjectId: async () => "demo-project" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("FCM HTTP v1 클라이언트", () => {
  it("messages:send에 Bearer 토큰과 { message } 본문으로 보낸다", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const client = createFcmHttpClient({ ...deps, fetchFn: async (url, init) => (calls.push({ url: String(url), init: init! }), json(200, { name: "projects/demo-project/messages/1" })) });
    expect(await client.send(message, { timeoutMs: 1000 })).toEqual({ ok: true });
    expect(calls[0]!.url).toBe("https://fcm.googleapis.com/v1/projects/demo-project/messages:send");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer access-secret");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ message });
  });

  it("UNREGISTERED 응답이면 UNREGISTERED, INVALID_ARGUMENT는 토큰 삭제 대상이 아니라 FCM_REJECTED", async () => {
    const unregistered = createFcmHttpClient({
      ...deps,
      fetchFn: async () => json(404, { error: { status: "NOT_FOUND", details: [{ "@type": "type.googleapis.com/google.firebase.fcm.v1.FcmError", errorCode: "UNREGISTERED" }] } }),
    });
    expect(await unregistered.send(message, { timeoutMs: 1000 })).toEqual({ ok: false, code: "UNREGISTERED" });
    const invalid = createFcmHttpClient({ ...deps, fetchFn: async () => json(400, { error: { status: "INVALID_ARGUMENT", details: [{ errorCode: "INVALID_ARGUMENT" }] } }) });
    expect(await invalid.send(message, { timeoutMs: 1000 })).toEqual({ ok: false, code: "FCM_REJECTED" });
  });

  it("401·403은 FCM_AUTH_ERROR, 429·5xx는 FCM_UNAVAILABLE", async () => {
    const codeFor = async (status: number) => (await createFcmHttpClient({ ...deps, fetchFn: async () => json(status, {}) }).send(message, { timeoutMs: 1000 }));
    expect(await codeFor(401)).toEqual({ ok: false, code: "FCM_AUTH_ERROR" });
    expect(await codeFor(403)).toEqual({ ok: false, code: "FCM_AUTH_ERROR" });
    expect(await codeFor(429)).toEqual({ ok: false, code: "FCM_UNAVAILABLE" });
    expect(await codeFor(503)).toEqual({ ok: false, code: "FCM_UNAVAILABLE" });
  });

  it("제한시간 안에 응답이 없으면 FCM_TIMEOUT이다(응답이 영영 안 와도)", async () => {
    const client = createFcmHttpClient({ ...deps, fetchFn: (_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason))) });
    const started = Date.now();
    expect(await client.send(message, { timeoutMs: 50 })).toEqual({ ok: false, code: "FCM_TIMEOUT" });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("인증 토큰을 얻다가 멈춰도 제한시간에 FCM_TIMEOUT이다", async () => {
    const client = createFcmHttpClient({ ...deps, getAccessToken: () => new Promise(() => undefined), fetchFn: async () => json(200, {}) });
    expect(await client.send(message, { timeoutMs: 50 })).toEqual({ ok: false, code: "FCM_TIMEOUT" });
  });

  it("네트워크 오류는 FCM_ERROR이고 로그에 토큰·접근 토큰이 없다", async () => {
    const lines: string[] = [];
    const client = createFcmHttpClient({
      ...deps,
      logger: { warn: (m, f) => void lines.push(m + JSON.stringify(f ?? {})) },
      fetchFn: async () => {
        throw new Error("connect failed tok-secret-value access-secret");
      },
    });
    expect(await client.send(message, { timeoutMs: 1000 })).toEqual({ ok: false, code: "FCM_ERROR" });
    expect(lines.join("")).not.toMatch(/tok-secret-value|access-secret/);
  });
});

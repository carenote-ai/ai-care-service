// `registerPushToken`: 요청 본문을 그대로 보내고, 응답을 contracts의 `PushTokenRegisterResponse`로 확인한다.
import { describe, expect, it } from "vitest";
import { createHttp, NetworkError } from "./client.js";
import { registerPushToken } from "./pushTokens.js";

const body = { fcmToken: "fcm-test-1", platform: "ANDROID", isNotificationEnabled: true, isEmergencyChannelEnabled: true } as const;
const httpReturning = (data: unknown, seen: { path?: string; body?: unknown } = {}) =>
  createHttp({
    baseUrl: "/api/v1",
    fetch: (async (url: string, init: RequestInit) => {
      seen.path = url;
      seen.body = JSON.parse(String(init.body));
      return new Response(JSON.stringify({ data, meta: { traceId: "t" } }), { status: 201 });
    }) as unknown as typeof fetch,
    appVersion: "0.0.0",
  });

describe("registerPushToken", () => {
  it("POST /push-tokens로 본문을 보내고 pushTokenId를 돌려준다", async () => {
    const seen: { path?: string; body?: unknown } = {};
    const id = "8b1c3a52-6a41-4c0e-9c0e-0a8a3f3d2b11";
    await expect(registerPushToken(httpReturning({ pushTokenId: id }, seen), body)).resolves.toEqual({ pushTokenId: id });
    expect(seen.path).toBe("/api/v1/push-tokens");
    expect(seen.body).toEqual(body);
  });

  it("응답 형식이 다르면 NetworkError이고 메시지에 토큰 값이 없다", async () => {
    const error = await registerPushToken(httpReturning({ pushTokenId: "x" }), body).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NetworkError);
    expect((error as Error).message).not.toContain(body.fcmToken);
  });
});

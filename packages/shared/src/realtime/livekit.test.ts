import { createHash, createHmac } from "node:crypto";
import { createServer, type AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createLiveKitRoomService, liveKitConfigFromEnv, LiveKitRequestError, signLiveKitToken, verifyLiveKitJwt, verifyLiveKitWebhook, type LiveKitConfig } from "./livekit.js";

// LiveKit 토큰·webhook 서명·방 닫기(#182). 키는 시험용 가짜 값입니다.

const config: LiveKitConfig = { url: "ws://livekit.test:7880", publicUrl: "wss://media.example.test", apiKey: "test-key", apiSecret: "test-secret-0123456789abcdef" };
const NOW = 1_800_000_000;

const decode = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** LiveKit 서버가 webhook에 붙이는 것과 같은 서명 토큰 */
function webhookAuth(body: string, secret = config.apiSecret, apiKey = config.apiKey): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ iss: apiKey, exp: NOW + 600, nbf: NOW, sha256: createHash("sha256").update(body).digest("base64") })).toString("base64url");
  const signature = createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url");
  return `${header}.${payload}.${signature}`;
}

describe("LiveKit 설정", () => {
  it("URL·키·시크릿이 모두 있어야 켜고, 바깥 주소가 없으면 서버 주소를 쓴다", () => {
    expect(liveKitConfigFromEnv({ LIVEKIT_URL: "ws://l:7880", LIVEKIT_API_KEY: "k" })).toBeNull();
    expect(liveKitConfigFromEnv({ LIVEKIT_URL: "ws://l:7880", LIVEKIT_API_KEY: "k", LIVEKIT_API_SECRET: "s" })).toEqual({ url: "ws://l:7880", publicUrl: "ws://l:7880", apiKey: "k", apiSecret: "s" });
    expect(liveKitConfigFromEnv({ LIVEKIT_URL: "ws://l:7880", LIVEKIT_API_KEY: "k", LIVEKIT_API_SECRET: "s", LIVEKIT_PUBLIC_URL: "wss://m" })?.publicUrl).toBe("wss://m");
  });
});

describe("시청 토큰", () => {
  const token = signLiveKitToken(config, {
    identity: "viewer:u1:abcd",
    ttlSec: 300,
    grant: { room: "incident-1", roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: false },
    nowSec: NOW,
  });

  it("구독만 되고 송출은 막힌 권한이며, 유효시간은 넘긴 남은 시간이다", () => {
    const claims = decode(token);
    expect(claims.video).toEqual({ room: "incident-1", roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: false });
    expect(claims.exp - claims.nbf).toBe(300);
    expect(claims.iss).toBe(config.apiKey);
    expect(claims.sub).toBe("viewer:u1:abcd");
  });

  it("같은 키로 검증되고, 다른 시크릿·만료 뒤에는 거부된다", () => {
    expect(verifyLiveKitJwt(config, token, NOW + 10)).not.toBeNull();
    expect(verifyLiveKitJwt({ ...config, apiSecret: "other" }, token, NOW)).toBeNull();
    expect(verifyLiveKitJwt(config, token, NOW + 300 + 11)).toBeNull();
  });

  it("유효시간이 0 이하면 만들지 않는다", () => {
    expect(() => signLiveKitToken(config, { identity: "x", ttlSec: 0, grant: {}, nowSec: NOW })).toThrow();
  });
});

describe("webhook 서명 검증 (F-LIVE-05)", () => {
  const body = JSON.stringify({ event: "participant_joined", room: { name: "incident-1" }, participant: { identity: "viewer:u1:abcd" } });

  it("API 시크릿으로 서명했고 본문 해시가 맞으면 받는다", () => {
    expect(verifyLiveKitWebhook(config, body, webhookAuth(body), NOW)).toBe(true);
    expect(verifyLiveKitWebhook(config, body, `Bearer ${webhookAuth(body)}`, NOW)).toBe(true);
  });

  it("서명이 틀리거나, 다른 키로 서명했거나, 본문이 바뀌었거나, 헤더가 없으면 거부한다", () => {
    expect(verifyLiveKitWebhook(config, body, webhookAuth(body, "wrong-secret"), NOW)).toBe(false);
    expect(verifyLiveKitWebhook(config, body, webhookAuth(body, config.apiSecret, "other-key"), NOW)).toBe(false);
    expect(verifyLiveKitWebhook(config, `${body} `, webhookAuth(body), NOW)).toBe(false);
    expect(verifyLiveKitWebhook(config, body, undefined, NOW)).toBe(false);
    expect(verifyLiveKitWebhook(config, body, "not-a-jwt", NOW)).toBe(false);
  });
});

describe("방 닫기", () => {
  it("Twirp DeleteRoom을 방 생성 권한 토큰으로 부르고, 없는 방(404)은 성공으로 본다", async () => {
    const calls: Array<{ url: string; auth: string; body: string }> = [];
    let status = 200;
    const rooms = createLiveKitRoomService(config, {
      nowSec: () => NOW,
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, auth: String((init.headers as Record<string, string>).Authorization), body: String(init.body) });
        return new Response("{}", { status });
      }) as unknown as typeof fetch,
    });
    await rooms.deleteRoom("incident-1");
    status = 404;
    await rooms.deleteRoom("incident-1");
    expect(calls[0]!.url).toBe("http://livekit.test:7880/twirp/livekit.RoomService/DeleteRoom");
    expect(JSON.parse(calls[0]!.body)).toEqual({ room: "incident-1" });
    const claims = decode(calls[0]!.auth.replace("Bearer ", ""));
    expect(claims.video).toMatchObject({ roomCreate: true });

    status = 503;
    await expect(rooms.deleteRoom("incident-1")).rejects.toBeInstanceOf(LiveKitRequestError);
  });

  /** Node `fetch`가 연결 단계에서 실패할 때의 모양: `TypeError("fetch failed")`이고 까닭은 `cause.code`에 있습니다. */
  const failingRooms = (error: Error) => createLiveKitRoomService(config, { nowSec: () => NOW, fetch: (async () => Promise.reject(error)) as unknown as typeof fetch });
  const connectError = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });

  it("미디어 서버가 떠 있지 않아 연결이 거부되면 닫을 방이 없는 것으로 본다(#1144)", async () => {
    await expect(failingRooms(connectError("ECONNREFUSED")).deleteRoom("incident-1")).resolves.toBeUndefined();
  });

  it("듣는 서버가 없는 포트에 실제 fetch로 불러도 던지지 않는다(#1144)", async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    const rooms = createLiveKitRoomService({ ...config, url: `ws://127.0.0.1:${port}` });
    await expect(rooms.deleteRoom("incident-1")).resolves.toBeUndefined();
  });

  it("시간 초과·주소 찾기 실패·연결 끊김은 던져 다시 시도하게 한다(#1144)", async () => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    await expect(failingRooms(timeout).deleteRoom("incident-1")).rejects.toBe(timeout);
    for (const code of ["ENOTFOUND", "ECONNRESET", "UND_ERR_CONNECT_TIMEOUT"]) {
      const error = connectError(code);
      await expect(failingRooms(error).deleteRoom("incident-1")).rejects.toBe(error);
    }
  });
});

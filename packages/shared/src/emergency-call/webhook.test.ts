import { describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { createLogger } from "../logger.js";
import {
  createDiscordMock119Transport,
  createMock119TransportFromEnv,
  FakeMock119Transport,
  MOCK_119_PROVIDER_ENV,
  MOCK_119_WEBHOOK_ENV,
} from "./webhook.js";
import type { FetchLike } from "../ops-alert/discord-transport.js";

// 이 값은 시험용 가짜 주소입니다. 실제 Discord 주소가 아닙니다. (비밀값 검사기가 오탐하지 않게 조각을 이어 만듭니다.)
const SECRET_URL = ["https://discord.com", "api", "webhooks", "987654321", "FAKE-TEST-119-SECRET"].join("/");
const config = loadConfig();
const timeoutSec = config.alert.mock119_timeout_sec;

function fetchReturning(response: () => Response, calls: { url: string; init: RequestInit }[] = []): FetchLike {
  return (url, init) => {
    calls.push({ url: String(url), init });
    return Promise.resolve(response());
  };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("모의 119 Discord 웹훅 전달 수단 (F-ESC-07)", () => {
  it("`?wait=true`로 보내고 응답의 메시지 ID를 돌려준다. 멘션은 막는다", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const transport = createDiscordMock119Transport({ webhookUrl: SECRET_URL, timeoutSec, fetch: fetchReturning(() => json(200, { id: "1234567890123456789" }), calls) });
    expect(await transport.send("[모의 119 신고] 시험")).toEqual({ ok: true, messageId: "1234567890123456789" });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!.url).searchParams.get("wait")).toBe("true");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ content: "[모의 119 신고] 시험", allowed_mentions: { parse: [] } });
  });

  it("2xx인데 메시지 ID가 없어도 성공이다(메시지는 올라갔을 수 있어 다시 보내지 않음)", async () => {
    const transport = createDiscordMock119Transport({ webhookUrl: SECRET_URL, timeoutSec, fetch: fetchReturning(() => new Response(null, { status: 204 })) });
    expect(await transport.send("x")).toEqual({ ok: true, messageId: null });
  });

  it("5xx는 다시 보낼 수 있는 실패다", async () => {
    const transport = createDiscordMock119Transport({ webhookUrl: SECRET_URL, timeoutSec, fetch: fetchReturning(() => json(503, {})) });
    expect(await transport.send("x")).toEqual({ ok: false, kind: "RETRYABLE", reason: "HTTP_503" });
  });

  it.each([401, 403, 404])("%i는 다시 보내도 소용없는 실패다", async (status) => {
    const transport = createDiscordMock119Transport({ webhookUrl: SECRET_URL, timeoutSec, fetch: fetchReturning(() => json(status, {})) });
    expect(await transport.send("x")).toEqual({ ok: false, kind: "FATAL", reason: `HTTP_${status}` });
  });

  it("429는 응답 본문의 retry_after(초)를 돌려준다. 본문이 없으면 Retry-After 헤더를 쓴다", async () => {
    const body = createDiscordMock119Transport({ webhookUrl: SECRET_URL, timeoutSec, fetch: fetchReturning(() => json(429, { retry_after: 1.5, global: false })) });
    expect(await body.send("x")).toEqual({ ok: false, kind: "RATE_LIMITED", reason: "HTTP_429", retryAfterSec: 1.5 });
    const header = createDiscordMock119Transport({ webhookUrl: SECRET_URL, timeoutSec, fetch: fetchReturning(() => new Response("", { status: 429, headers: { "retry-after": "3" } })) });
    expect(await header.send("x")).toEqual({ ok: false, kind: "RATE_LIMITED", reason: "HTTP_429", retryAfterSec: 3 });
  });

  it("429에 대기 시간이 없으면 다시 보낼 수 있는 실패로 본다", async () => {
    const transport = createDiscordMock119Transport({ webhookUrl: SECRET_URL, timeoutSec, fetch: fetchReturning(() => new Response("not json", { status: 429 })) });
    expect(await transport.send("x")).toEqual({ ok: false, kind: "RETRYABLE", reason: "HTTP_429" });
  });

  it("제한시간 안에 응답이 없으면 TIMEOUT 실패다", async () => {
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
      });
    const transport = createDiscordMock119Transport({ webhookUrl: SECRET_URL, timeoutSec: 0.02, fetch: hanging });
    expect(await transport.send("x")).toEqual({ ok: false, kind: "RETRYABLE", reason: "TIMEOUT" });
  });

  it("네트워크 오류의 문구(주소가 섞일 수 있음)는 결과에 싣지 않는다", async () => {
    const failing: FetchLike = () => Promise.reject(new Error(`connect failed ${SECRET_URL}`));
    const transport = createDiscordMock119Transport({ webhookUrl: SECRET_URL, timeoutSec, fetch: failing });
    const result = await transport.send("x");
    expect(result).toEqual({ ok: false, kind: "RETRYABLE", reason: "NETWORK" });
    expect(JSON.stringify(result)).not.toContain("FAKE-TEST-119-SECRET");
  });

  it("Discord 주소가 아니면 키 이름만 알리고 만들지 않는다(주소 값은 오류에 없음)", () => {
    const bad = "https://example.com/hook/FAKE-TEST-119-SECRET";
    expect(() => createDiscordMock119Transport({ webhookUrl: bad, timeoutSec })).toThrow(MOCK_119_WEBHOOK_ENV);
    try {
      createDiscordMock119Transport({ webhookUrl: bad, timeoutSec });
    } catch (error) {
      expect(String(error)).not.toContain("FAKE-TEST-119-SECRET");
    }
  });
});

describe("모의 119 가짜 웹훅 (로컬·시험)", () => {
  const logs: string[] = [];
  const logger = () => createLogger({ service: "test", write: (line) => logs.push(line) });

  it("기본은 항상 성공하고 콘솔 로그만 남긴다", async () => {
    logs.length = 0;
    const fake = new FakeMock119Transport(logger());
    const first = await fake.send("[모의 119 신고] 사건");
    expect(first.ok).toBe(true);
    expect(fake.sent).toEqual(["[모의 119 신고] 사건"]);
    expect(logs.join("\n")).toContain("가짜 모의 119");
  });

  it("5xx·429·제한시간 초과·401을 순서대로 낼 수 있고, 그 뒤에는 정한 결과를 반복한다", async () => {
    const fake = new FakeMock119Transport(logger(), [{ status: 500 }, { rateLimited: 40 }, "TIMEOUT", { status: 401 }], "OK");
    expect(await fake.send("a")).toEqual({ ok: false, kind: "RETRYABLE", reason: "HTTP_500" });
    expect(await fake.send("a")).toEqual({ ok: false, kind: "RATE_LIMITED", reason: "HTTP_429", retryAfterSec: 40 });
    expect(await fake.send("a")).toEqual({ ok: false, kind: "RETRYABLE", reason: "TIMEOUT" });
    expect(await fake.send("a")).toEqual({ ok: false, kind: "FATAL", reason: "HTTP_401" });
    expect((await fake.send("a")).ok).toBe(true);
    expect(fake.attemptCount).toBe(5);
    expect(fake.sent).toHaveLength(1);
  });
});

describe("환경변수로 고르는 전달 수단", () => {
  const logger = createLogger({ service: "test", write: () => undefined });

  it("비어 있거나 console이면 가짜 웹훅이다", () => {
    expect(createMock119TransportFromEnv({}, { logger, policy: { timeoutSec } })).toBeInstanceOf(FakeMock119Transport);
    expect(createMock119TransportFromEnv({ [MOCK_119_PROVIDER_ENV]: "console" }, { logger, policy: { timeoutSec } })).toBeInstanceOf(FakeMock119Transport);
  });

  it("discord인데 주소가 없으면 키 이름만 알리고 켜지지 않는다", () => {
    expect(() => createMock119TransportFromEnv({ [MOCK_119_PROVIDER_ENV]: "discord" }, { logger, policy: { timeoutSec } })).toThrow(MOCK_119_WEBHOOK_ENV);
  });

  it("모르는 값이면 키 이름만 알리고 켜지지 않는다", () => {
    expect(() => createMock119TransportFromEnv({ [MOCK_119_PROVIDER_ENV]: "slack" }, { logger, policy: { timeoutSec } })).toThrow(MOCK_119_PROVIDER_ENV);
  });

  it("운영 알림 웹훅 주소는 119 신고에 쓰지 않는다(키가 다르다)", () => {
    expect(MOCK_119_WEBHOOK_ENV).not.toBe("DISCORD_OPS_WEBHOOK_URL");
    expect(() => createMock119TransportFromEnv({ [MOCK_119_PROVIDER_ENV]: "discord", DISCORD_OPS_WEBHOOK_URL: SECRET_URL }, { logger, policy: { timeoutSec } })).toThrow(MOCK_119_WEBHOOK_ENV);
  });
});

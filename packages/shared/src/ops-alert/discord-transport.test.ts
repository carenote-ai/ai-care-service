import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config/index.js";
import { createLogger } from "../logger.js";
import {
  createDiscordTransport,
  createMemoryDedupe,
  createOpsAlerter,
  createOpsAlertTransportFromEnv,
  FakeOpsAlertTransport,
  opsAlertPolicyFromConfig,
  type FetchLike,
} from "./index.js";

// 이 값은 시험용 가짜 주소입니다. 실제 Discord 주소가 아닙니다.
// (비밀값 검사기가 오탐하지 않게 조각을 이어 만듭니다.)
const SECRET_URL = ["https://discord.com", "api", "webhooks", "123456789", "FAKE-TEST-SECRET-TOKEN"].join("/");
const config = loadConfig();
const policy = opsAlertPolicyFromConfig(config);

afterEach(() => vi.useRealTimers());

function fetchReturning(status: number, calls: { url: string; init: RequestInit }[] = []): FetchLike {
  return (url, init) => {
    calls.push({ url: String(url), init });
    return Promise.resolve(new Response(status === 204 ? null : "{}", { status }));
  };
}

describe("Discord 웹훅 전달 수단", () => {
  it("JSON으로 보내고 멘션은 막는다. 204면 성공", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const transport = createDiscordTransport({ webhookUrl: SECRET_URL, timeoutSec: policy.timeoutSec, fetch: fetchReturning(204, calls) });
    expect(await transport.send("[운영 알림] 시험")).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(SECRET_URL);
    expect(calls[0]?.init.method).toBe("POST");
    expect(new Headers(calls[0]?.init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ content: "[운영 알림] 시험", allowed_mentions: { parse: [] } });
  });

  it.each([
    [429, true, "HTTP_429"],
    [500, true, "HTTP_500"],
    [503, true, "HTTP_503"],
    [401, false, "HTTP_401"],
    [403, false, "HTTP_403"],
    [404, false, "HTTP_404"],
  ])("응답 %i는 다시 보낼지(%s)를 알려 준다", async (status, retryable, reason) => {
    const transport = createDiscordTransport({ webhookUrl: SECRET_URL, timeoutSec: policy.timeoutSec, fetch: fetchReturning(status) });
    expect(await transport.send("x")).toEqual({ ok: false, retryable, reason });
  });

  it("네트워크 오류는 다시 보낼 수 있는 실패로 다루고, 오류 문구(주소 포함 가능)는 옮기지 않는다", async () => {
    const transport = createDiscordTransport({
      webhookUrl: SECRET_URL,
      timeoutSec: policy.timeoutSec,
      fetch: () => Promise.reject(new TypeError(`fetch failed for ${SECRET_URL}`)),
    });
    const result = await transport.send("x");
    expect(result).toEqual({ ok: false, retryable: true, reason: "NETWORK" });
    expect(JSON.stringify(result)).not.toContain("FAKE-TEST-SECRET-TOKEN");
  });

  it("제한시간 안에 답이 없으면 끊고 다시 보낼 수 있는 실패로 다룬다", async () => {
    vi.useFakeTimers();
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    const transport = createDiscordTransport({ webhookUrl: SECRET_URL, timeoutSec: policy.timeoutSec, fetch: hanging });
    const pending = transport.send("x");
    await vi.advanceTimersByTimeAsync(policy.timeoutSec * 1000);
    expect(await pending).toEqual({ ok: false, retryable: true, reason: "TIMEOUT" });
  });

  it.each([
    ["빈 값", ""],
    ["https가 아님", "http://discord.com/api/webhooks/1/x"],
    ["Discord 주소가 아님", "https://example.com/api/webhooks/1/x"],
    ["주소 모양이 아님", "not a url FAKE-TEST-SECRET-TOKEN"],
  ])("웹훅 주소가 틀리면(%s) 만들 때 실패하고, 오류에 주소를 싣지 않는다", (_name, value) => {
    let message = "";
    try {
      createDiscordTransport({ webhookUrl: value, timeoutSec: policy.timeoutSec, fetch: fetchReturning(204) });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("DISCORD_OPS_WEBHOOK_URL");
    expect(message).not.toContain("FAKE-TEST-SECRET-TOKEN");
    expect(message).not.toContain(value === "" ? "\u0000" : value);
  });
});

describe("운영 알림 함수와 Discord 전달 수단", () => {
  it("모든 시도가 실패해도 웹훅 주소가 로그에 남지 않고, 설정한 횟수만큼만 부른다", async () => {
    const lines: string[] = [];
    const logger = createLogger({ service: "dlq-handler", level: "debug", write: (line) => void lines.push(line) });
    const calls: { url: string; init: RequestInit }[] = [];
    const transport = createDiscordTransport({ webhookUrl: SECRET_URL, timeoutSec: policy.timeoutSec, fetch: fetchReturning(500, calls) });
    const sendOpsAlert = createOpsAlerter({ transport, dedupe: createMemoryDedupe(), logger, policy, sleep: () => Promise.resolve() });
    const result = await sendOpsAlert({
      kind: "MOCK_119_CALL_FAILED",
      subjectId: "3f0c1c52-6f0e-4a55-9a58-1b0f3a0e9c11",
      messageType: "ESCALATION_TIMER",
      stage: 2,
      reason: "DISCORD_5XX",
    });
    expect(result).toMatchObject({ status: "FAILED", attempts: config.alert.send_retry_count });
    expect(calls).toHaveLength(config.alert.send_retry_count);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).not.toContain("FAKE-TEST-SECRET-TOKEN");
      expect(line).not.toContain("discord.com");
      expect(line).not.toContain("webhooks");
    }
  });
});

describe("환경변수로 전달 수단 고르기", () => {
  const logger = createLogger({ service: "worker", write: () => undefined });

  it("OPS_ALERT_PROVIDER가 없거나 console이면 가짜 구현(콘솔 로그)이다", () => {
    expect(createOpsAlertTransportFromEnv({}, { logger, policy })).toBeInstanceOf(FakeOpsAlertTransport);
    expect(createOpsAlertTransportFromEnv({ OPS_ALERT_PROVIDER: "console" }, { logger, policy })).toBeInstanceOf(FakeOpsAlertTransport);
  });

  it("discord인데 DISCORD_OPS_WEBHOOK_URL이 없으면 키 이름만 알리고 실패한다", () => {
    expect(() => createOpsAlertTransportFromEnv({ OPS_ALERT_PROVIDER: "discord" }, { logger, policy })).toThrow("DISCORD_OPS_WEBHOOK_URL");
  });

  it("discord에 주소가 있으면 Discord 전달 수단이다", () => {
    const transport = createOpsAlertTransportFromEnv(
      { OPS_ALERT_PROVIDER: "discord", DISCORD_OPS_WEBHOOK_URL: SECRET_URL },
      { logger, policy, fetch: fetchReturning(204) },
    );
    expect(transport).not.toBeInstanceOf(FakeOpsAlertTransport);
  });

  it("모르는 값이면 키 이름만 알리고 실패한다", () => {
    expect(() => createOpsAlertTransportFromEnv({ OPS_ALERT_PROVIDER: "slack" }, { logger, policy })).toThrow("OPS_ALERT_PROVIDER");
  });
});

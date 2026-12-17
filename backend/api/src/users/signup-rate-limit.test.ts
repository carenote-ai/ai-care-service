import { AppError, createLogger } from "@ai-care/shared";
import { createMemoryRedisHub, type RedisLike } from "@ai-care/shared/realtime";
import { afterAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";
import { createSignupRateLimit, signupRateKey } from "./signup-rate-limit.js";

// 가입 API 요청 횟수 제한 (이슈 #641, 부록 B 27번). 값은 시험에서 넘깁니다(운영 값은 config `auth.signup_rate_per_min`, `auth.signup_rate_redis_timeout_sec`).
const PER_MIN = 10;
const REDIS_TIMEOUT_SEC = 1;
const IP_A = "203.0.113.10";
const IP_B = "203.0.113.20";
const IP_C = "203.0.113.30";
const IP_D = "203.0.113.40";
const ALB_IP = "10.0.1.5";

function setup(startMs = Date.UTC(2026, 11, 16, 3, 0, 0)) {
  let nowMs = startMs;
  const hub = createMemoryRedisHub({ now: () => nowMs });
  const logLines: string[] = [];
  const logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
  const check = createSignupRateLimit({ redis: hub.client(), perMin: PER_MIN, redisTimeoutSec: REDIS_TIMEOUT_SEC, logger });
  return {
    hub,
    check,
    logLines,
    advance: (ms: number) => {
      nowMs += ms;
    },
  };
}

async function errorOf(promise: Promise<void>): Promise<AppError | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    return error as AppError;
  }
}

describe("가입 요청 횟수 제한 (#641)", () => {
  it("같은 IP의 11번째 요청은 429 AUTH_LOGIN_LOCKED이고 retryAfterSec는 다음 1분 칸까지 남은 초다", async () => {
    const { check, advance } = setup();
    advance(15_000); // 칸 시작 뒤 15초
    for (let i = 0; i < PER_MIN; i += 1) await expect(check(IP_A)).resolves.toBeUndefined();
    const error = await errorOf(check(IP_A));
    expect(error).toBeInstanceOf(AppError);
    expect(error).toMatchObject({ code: "AUTH_LOGIN_LOCKED", httpStatus: 429, details: { retryAfterSec: 45 } });
  });

  it("1분 뒤(다음 칸)에는 다시 받는다", async () => {
    const { check, advance } = setup();
    for (let i = 0; i < PER_MIN; i += 1) await check(IP_A);
    expect(await errorOf(check(IP_A))).not.toBeNull();
    advance(60_000);
    await expect(check(IP_A)).resolves.toBeUndefined();
  });

  it("다른 IP는 영향을 받지 않는다", async () => {
    const { check } = setup();
    for (let i = 0; i < PER_MIN + 3; i += 1) await errorOf(check(IP_A));
    for (let i = 0; i < PER_MIN; i += 1) await expect(check(IP_B)).resolves.toBeUndefined();
  });

  it("Redis 키에 IP 원문을 남기지 않고, 칸이 끝난 뒤 키가 사라진다", async () => {
    const { hub, check, advance } = setup();
    await check(IP_A);
    const windowIndex = Math.floor(Date.UTC(2026, 11, 16, 3, 0, 0) / 60_000);
    const key = signupRateKey(IP_A, windowIndex);
    expect(key).not.toContain(IP_A);
    expect(hub.has(key)).toBe(true);
    advance(120_000);
    expect(hub.has(key)).toBe(false);
  });

  it("Redis를 쓸 수 없으면 막지 않고 경고 로그를 남긴다(로그에 IP 원문 없음)", async () => {
    const broken = new Proxy({} as RedisLike, {
      get: () => async () => {
        throw new Error("redis down");
      },
    });
    const logLines: string[] = [];
    const logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
    const check = createSignupRateLimit({ redis: broken, perMin: PER_MIN, redisTimeoutSec: REDIS_TIMEOUT_SEC, logger });
    await expect(check(IP_A)).resolves.toBeUndefined();
    expect(logLines.join("\n")).toContain("가입 요청 횟수를 셀 수 없어");
    expect(logLines.join("\n")).not.toContain(IP_A);
  });

  it.each(["time", "hincrby", "expire"] as const)(
    "Redis가 %s에 응답하지 않으면 1초 뒤 막지 않고 경고 로그를 남긴다(로그에 IP 원문 없음)",
    async (silentCommand) => {
      vi.useFakeTimers();
      try {
        const hub = createMemoryRedisHub();
        const silent = new Proxy(hub.client(), {
          get: (target, name) =>
            name === silentCommand ? () => new Promise(() => undefined) : Reflect.get(target, name, target),
        });
        const logLines: string[] = [];
        const logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
        const check = createSignupRateLimit({ redis: silent, perMin: PER_MIN, redisTimeoutSec: REDIS_TIMEOUT_SEC, logger });
        let passed = false;
        const pending = check(IP_A).then(() => {
          passed = true;
        });
        await vi.advanceTimersByTimeAsync(REDIS_TIMEOUT_SEC * 1000 - 1);
        expect(passed).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(passed).toBe(true);
        await pending;
        expect(logLines.join("\n")).toContain("가입 요청 횟수를 셀 수 없어");
        expect(logLines.join("\n")).not.toContain(IP_A);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("제때 답하면 시간 제한 타이머를 남기지 않는다", async () => {
    vi.useFakeTimers();
    try {
      const { check } = setup();
      await check(IP_A);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("POST /api/v1/users의 요청 횟수 제한 (#641)", () => {
  // DB 없이 봅니다(가짜 DB라 한도 안의 요청은 500으로 끝남). 횟수는 본문 검사·처리보다 먼저(`onRequest`) 세므로,
  // 한도 안의 요청은 429가 아니고 한도를 넘은 요청은 처리기에 가기 전에 429인지만 봅니다. 가입 성공까지는 `signup.db.test.ts`가 봅니다.
  const logger = createLogger({ service: "test", level: "error", write: () => undefined });
  const hub = createMemoryRedisHub();
  const appPromise = buildApp({
    logger,
    // 운영처럼 ALB 한 단계 뒤에 있다고 봅니다(config `http.trust_proxy_hops`, 12/16 인프라 확인).
    trustProxyHops: 1,
    checkDatabase: async () => undefined,
    signup: {
      db: {} as never,
      cipher: {} as never,
      outbox: {} as never,
      logger,
      jwtSecret: "test-secret-test-secret-test-secret",
      rateLimit: { redis: hub.client(), perMin: PER_MIN, redisTimeoutSec: REDIS_TIMEOUT_SEC },
    },
  });
  afterAll(async () => (await appPromise).close());

  const post = async (remoteAddress: string) =>
    (await appPromise).inject({ method: "POST", url: "/api/v1/users", payload: { role: "ADMIN" }, remoteAddress });
  /** ALB(`10.0.1.5`)를 거쳐 온 요청. ALB는 받은 `X-Forwarded-For` 끝에 보낸 사람 IP를 붙입니다(append). */
  const viaAlb = async (clientIp: string, spoofed?: string) =>
    (await appPromise).inject({
      method: "POST",
      url: "/api/v1/users",
      payload: { role: "ADMIN" },
      remoteAddress: ALB_IP,
      headers: { "x-forwarded-for": spoofed ? `${spoofed}, ${clientIp}` : clientIp },
    });

  it("같은 IP의 11번째는 429와 공통 오류 형식(AUTH_LOGIN_LOCKED, retryAfterSec)이고, 다른 IP는 그대로 받는다", async () => {
    for (let i = 0; i < PER_MIN; i += 1) expect((await post(IP_A)).statusCode).not.toBe(429);
    const limited = await post(IP_A);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({
      error: { code: "AUTH_LOGIN_LOCKED", details: { retryAfterSec: expect.any(Number) }, traceId: expect.any(String) },
    });
    expect((await post(IP_B)).statusCode).not.toBe(429);
  });

  it("ALB 뒤에서는 X-Forwarded-For 끝의 사용자 IP로 센다(ALB IP로 묶이지 않음)", async () => {
    for (let i = 0; i < PER_MIN; i += 1) expect((await viaAlb(IP_C)).statusCode).not.toBe(429);
    expect((await viaAlb(IP_C)).statusCode).toBe(429);
    // 같은 ALB를 거쳐도 다른 사용자는 따로 센다
    expect((await viaAlb(IP_D)).statusCode).not.toBe(429);
  });

  it("X-Forwarded-For 앞부분을 꾸며 보내도 제한을 피하지 못한다", async () => {
    // IP_C는 위 시험에서 이미 한도를 넘었다. 요청마다 다른 가짜 IP를 앞에 붙여도 ALB가 붙인 진짜 IP로 센다.
    for (let i = 0; i < 3; i += 1) expect((await viaAlb(IP_C, `198.51.100.${i + 1}`)).statusCode).toBe(429);
  });
});

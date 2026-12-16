import { AppError, createLogger } from "@ai-care/shared";
import { createMemoryRedisHub, type RedisLike } from "@ai-care/shared/realtime";
import { afterAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { createSignupRateLimit, signupRateKey } from "./signup-rate-limit.js";

// 가입 API 요청 횟수 제한 (이슈 #641, 부록 B 27번). 값은 시험에서 넘깁니다(운영 값은 config `auth.signup_rate_per_min`).
const PER_MIN = 10;
const IP_A = "203.0.113.10";
const IP_B = "203.0.113.20";

function setup(startMs = Date.UTC(2026, 11, 16, 3, 0, 0)) {
  let nowMs = startMs;
  const hub = createMemoryRedisHub({ now: () => nowMs });
  const logLines: string[] = [];
  const logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
  const check = createSignupRateLimit({ redis: hub.client(), perMin: PER_MIN, logger });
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
    const check = createSignupRateLimit({ redis: broken, perMin: PER_MIN, logger });
    await expect(check(IP_A)).resolves.toBeUndefined();
    expect(logLines.join("\n")).toContain("가입 요청 횟수를 셀 수 없어");
    expect(logLines.join("\n")).not.toContain(IP_A);
  });
});

describe("POST /api/v1/users의 요청 횟수 제한 (#641)", () => {
  // DB 없이 봅니다(가짜 DB라 한도 안의 요청은 500으로 끝남). 횟수는 본문 검사·처리보다 먼저(`onRequest`) 세므로,
  // 한도 안의 요청은 429가 아니고 한도를 넘은 요청은 처리기에 가기 전에 429인지만 봅니다. 가입 성공까지는 `signup.db.test.ts`가 봅니다.
  const logger = createLogger({ service: "test", level: "error", write: () => undefined });
  const hub = createMemoryRedisHub();
  const appPromise = buildApp({
    logger,
    checkDatabase: async () => undefined,
    signup: {
      db: {} as never,
      cipher: {} as never,
      outbox: {} as never,
      logger,
      jwtSecret: "test-secret-test-secret-test-secret",
      rateLimit: { redis: hub.client(), perMin: PER_MIN },
    },
  });
  afterAll(async () => (await appPromise).close());

  const post = async (remoteAddress: string) =>
    (await appPromise).inject({ method: "POST", url: "/api/v1/users", payload: { role: "ADMIN" }, remoteAddress });

  it("같은 IP의 11번째는 429와 공통 오류 형식(AUTH_LOGIN_LOCKED, retryAfterSec)이고, 다른 IP는 그대로 받는다", async () => {
    for (let i = 0; i < PER_MIN; i += 1) expect((await post(IP_A)).statusCode).not.toBe(429);
    const limited = await post(IP_A);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({
      error: { code: "AUTH_LOGIN_LOCKED", details: { retryAfterSec: expect.any(Number) }, traceId: expect.any(String) },
    });
    expect((await post(IP_B)).statusCode).not.toBe(429);
  });
});

import { createLogger } from "@ai-care/shared";
import { createMemoryRedisHub, type RedisLike } from "@ai-care/shared/realtime";
import { describe, expect, it } from "vitest";
import { createChatConcurrencyGate, createChatRateLimiter } from "./usage-limit.js";

// 이슈 #167: 사용자별 분당 횟수(Redis 1분 고정 창, 닿지 않으면 프로세스 안)와 프로세스별 동시 질문 수 (명세 08 F-CHAT-03 8번)

const logger = createLogger({ service: "test", level: "error" });

describe("사용자별 분당 횟수", () => {
  it("1분 안 11번째는 거절하고 창이 끝날 때까지 남은 초를 준다", async () => {
    let nowMs = Date.UTC(2026, 11, 17, 1, 0, 15);
    const hub = createMemoryRedisHub({ now: () => nowMs });
    const limiter = createChatRateLimiter({ redis: hub.client(), limitPerMin: 10, logger });
    for (let i = 0; i < 10; i += 1) expect(await limiter.hit("u-1")).toEqual({ isAllowed: true });
    expect(await limiter.hit("u-1")).toEqual({ isAllowed: false, retryAfterSec: 45 });
    // 다른 사용자는 따로 셉니다.
    expect(await limiter.hit("u-2")).toEqual({ isAllowed: true });
    // 다음 창에서는 다시 됩니다.
    nowMs += 45_000;
    expect(await limiter.hit("u-1")).toEqual({ isAllowed: true });
  });

  it("API 프로세스가 여러 개여도 같은 Redis로 함께 센다", async () => {
    const nowMs = Date.UTC(2026, 11, 17, 1, 0, 0);
    const hub = createMemoryRedisHub({ now: () => nowMs });
    const first = createChatRateLimiter({ redis: hub.client(), limitPerMin: 10, logger });
    const second = createChatRateLimiter({ redis: hub.client(), limitPerMin: 10, logger });
    for (let i = 0; i < 5; i += 1) await first.hit("u-1");
    for (let i = 0; i < 5; i += 1) await second.hit("u-1");
    expect((await first.hit("u-1")).isAllowed).toBe(false);
  });

  it("Redis에 닿지 않으면 프로세스 안에서 세고 질문을 막지 않는다", async () => {
    const broken = new Proxy({} as RedisLike, {
      get: () => async () => {
        throw new Error("connection refused");
      },
    });
    const nowMs = Date.UTC(2026, 11, 17, 1, 0, 50);
    const limiter = createChatRateLimiter({ redis: broken, limitPerMin: 10, logger, now: () => nowMs });
    for (let i = 0; i < 10; i += 1) expect((await limiter.hit("u-1")).isAllowed).toBe(true);
    expect(await limiter.hit("u-1")).toEqual({ isAllowed: false, retryAfterSec: 10 });
  });
});

describe("동시에 LLM을 기다리는 질문 수", () => {
  it("4개까지 잡고 5번째는 기다리지 않고 거절한다. 놓으면 다시 잡힌다", () => {
    const gate = createChatConcurrencyGate(4);
    const releases = [1, 2, 3, 4].map(() => gate.tryAcquire());
    expect(releases.every((release) => release !== null)).toBe(true);
    expect(gate.tryAcquire()).toBeNull();
    releases[0]!();
    releases[0]!(); // 두 번 놓아도 한 자리만 풀립니다.
    expect(gate.inUse).toBe(3);
    expect(gate.tryAcquire()).not.toBeNull();
    expect(gate.tryAcquire()).toBeNull();
  });
});

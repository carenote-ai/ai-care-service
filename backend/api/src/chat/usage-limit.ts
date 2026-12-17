import type { Logger } from "@ai-care/shared";
import type { RedisLike } from "@ai-care/shared/realtime";

// 보고서 챗봇의 사용량 제한 (명세 08 F-CHAT-03 8번, 이슈 #167).
//  - 사용자별 분당 횟수: Redis의 1분 고정 창 카운터. API 프로세스가 여러 개여도 같게 셉니다. Redis에 닿지 않으면 프로세스 안 카운터로 셉니다(G-30, 부록 B 148번).
//  - 동시에 LLM을 기다리는 질문 수: 프로세스마다 셉니다. 넘으면 기다리지 않고 바로 거절합니다(긴급 API와 같은 프로세스라 자원을 차지하지 않게).

const WINDOW_MS = 60_000;
/** 창이 끝난 뒤에도 잠깐 남겨 두는 시간. 창마다 키가 달라 지난 창의 키는 다시 쓰지 않습니다. */
const KEY_TTL_SEC = 2 * (WINDOW_MS / 1000);

export type RateLimitResult = { isAllowed: true } | { isAllowed: false; retryAfterSec: number };

export interface ChatRateLimiter {
  /** 질문 한 번을 셉니다. 넘었으면 다시 물을 수 있을 때까지 남은 초를 돌려줍니다. */
  hit(userId: string): Promise<RateLimitResult>;
}

export interface ChatRateLimiterOptions {
  redis: RedisLike;
  /** `chat.rate_limit_per_min` */
  limitPerMin: number;
  logger: Logger;
  /** Redis에 닿지 않을 때 쓰는 시계(시험용) */
  now?: () => number;
}

const resultOf = (count: number, limit: number, nowMs: number): RateLimitResult => {
  if (count <= limit) return { isAllowed: true };
  const windowEndMs = (Math.floor(nowMs / WINDOW_MS) + 1) * WINDOW_MS;
  return { isAllowed: false, retryAfterSec: Math.max(1, Math.ceil((windowEndMs - nowMs) / 1000)) };
};

export function createChatRateLimiter({ redis, limitPerMin, logger, now = Date.now }: ChatRateLimiterOptions): ChatRateLimiter {
  // 프로세스 안 카운터: 창 번호와 사용자별 횟수. 창이 바뀌면 비웁니다.
  let localWindow = -1;
  const localCounts = new Map<string, number>();
  const countLocally = (userId: string, nowMs: number): number => {
    const window = Math.floor(nowMs / WINDOW_MS);
    if (window !== localWindow) {
      localWindow = window;
      localCounts.clear();
    }
    const count = (localCounts.get(userId) ?? 0) + 1;
    localCounts.set(userId, count);
    return count;
  };

  return {
    async hit(userId) {
      try {
        // 서버마다 시계가 달라도 같은 창으로 세도록 Redis 서버 시각을 씁니다.
        const nowMs = await redis.time();
        const key = `chat:rate:${Math.floor(nowMs / WINDOW_MS)}`;
        const count = await redis.hincrby(key, userId, 1);
        if (count === 1) await redis.expire(key, KEY_TTL_SEC);
        return resultOf(count, limitPerMin, nowMs);
      } catch (error) {
        // 질문은 막지 않고 이 프로세스 안에서만 셉니다.
        logger.warn("Redis에 닿지 않아 챗봇 질문 횟수를 프로세스 안에서 셈", { reason: error instanceof Error ? error.name : "알 수 없음" });
        const nowMs = now();
        return resultOf(countLocally(userId, nowMs), limitPerMin, nowMs);
      }
    },
  };
}

export interface ChatConcurrencyGate {
  /** 자리가 있으면 잡고 놓는 함수를, 없으면 `null`을 돌려줍니다. 기다리지 않습니다. */
  tryAcquire(): (() => void) | null;
  /** 지금 잡힌 자리 수(시험·로그용) */
  readonly inUse: number;
}

/** `chat.max_concurrency`개까지. 프로세스마다 하나 만듭니다. */
export function createChatConcurrencyGate(max: number): ChatConcurrencyGate {
  let inUse = 0;
  return {
    tryAcquire() {
      if (inUse >= max) return null;
      inUse += 1;
      let isReleased = false;
      return () => {
        if (isReleased) return;
        isReleased = true;
        inUse -= 1;
      };
    },
    get inUse() {
      return inUse;
    },
  };
}

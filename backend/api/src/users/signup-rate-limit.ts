import { createHash } from "node:crypto";
import { appErrorOf, type Logger } from "@ai-care/shared";
import type { RedisLike } from "@ai-care/shared/realtime";

// 가입 API(`POST /api/v1/users`) 요청 횟수 제한 (보안 파트 답 #308 B 27, 이슈 #641).
// 가입 화면이 "이미 쓰고 있는 아이디"(409)를 알려 주므로, 같은 IP에서 1분에 `auth.signup_rate_per_min`번까지만 받습니다.
// - 세는 곳은 Redis(`REDIS_URL`)라 API 서버가 여러 대여도 한 IP의 횟수가 합쳐집니다. 시각도 Redis 서버 시계(`TIME`)로 잽니다.
// - 1분 단위로 나눈 칸마다 셉니다(고정 창). 칸이 바뀌면 다시 받습니다.
// - IP 원문은 Redis 키에 남기지 않고 해시로 바꿔 씁니다. 키는 칸이 끝난 뒤 사라집니다.
// - 넘으면 429 `AUTH_LOGIN_LOCKED`와 `details.retryAfterSec`(다음 칸까지 남은 초). 가입 전용 코드가 공통 규약·contracts에 없어
//   새로 만들지 않고 가장 가까운 기존 코드를 씁니다(이슈 #641 "하지 말 것").
// - Redis를 쓸 수 없으면 가입을 막지 않고 경고 로그만 남깁니다.

const WINDOW_MS = 60_000;
/** 칸이 끝난 뒤에도 키가 남지 않게 칸 두 개 길이로 보관 시간을 잡습니다. */
const KEY_TTL_SEC = (2 * WINDOW_MS) / 1000;

export interface SignupRateLimitDeps {
  redis: RedisLike;
  /** `auth.signup_rate_per_min` */
  perMin: number;
  logger: Logger;
}

export function signupRateKey(ip: string, windowIndex: number): string {
  const ipHash = createHash("sha256").update(ip).digest("hex").slice(0, 32);
  return `rate:signup:${windowIndex}:${ipHash}`;
}

/** 이 IP의 가입 요청을 하나 세고, 한도를 넘었으면 429를 던집니다. */
export function createSignupRateLimit(deps: SignupRateLimitDeps) {
  const { redis, perMin, logger } = deps;

  return async function checkSignupRate(ip: string): Promise<void> {
    let count: number;
    let nowMs: number;
    let windowIndex: number;
    try {
      nowMs = await redis.time();
      windowIndex = Math.floor(nowMs / WINDOW_MS);
      const key = signupRateKey(ip, windowIndex);
      count = await redis.hincrby(key, "count", 1);
      await redis.expire(key, KEY_TTL_SEC);
    } catch (error) {
      logger.warn("가입 요청 횟수를 셀 수 없어 제한 없이 받음", { error });
      return;
    }
    if (count > perMin) {
      const retryAfterSec = Math.max(1, Math.ceil(((windowIndex + 1) * WINDOW_MS - nowMs) / 1000));
      throw appErrorOf("AUTH_LOGIN_LOCKED", { retryAfterSec });
    }
  };
}

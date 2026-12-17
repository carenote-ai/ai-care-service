import { createHash, randomBytes } from "node:crypto";
import type { RedisLike } from "@ai-care/shared/realtime";
import { z } from "zod";

// 실시간 구독 1회용 티켓 `wsTicket` (명세 06장 3-5, 01장 `live.ws_ticket_ttl_sec`, 이슈 #182).
// 열람 토큰 API가 발급하고 WebSocket `SUBSCRIBE`가 한 번 씁니다. 서버 여러 대가 같은 Redis에 두고 씁니다.
// 티켓 값은 저장하지 않고 SHA-256만 키로 둡니다(Redis를 읽어도 티켓을 쓸 수 없게). 로그에 티켓을 남기지 않습니다.
// "한 번만"은 `HINCRBY`(원자적)로 셉니다. 두 서버에서 동시에 같은 티켓을 써도 한쪽만 1을 받습니다.

const claimSchema = z.object({ userId: z.uuid(), incidentId: z.uuid() });
export type LiveTicketClaim = z.infer<typeof claimSchema>;

const keyOf = (ticket: string): string => `live:ws-ticket:${createHash("sha256").update(ticket).digest("hex")}`;

export interface LiveTicketStore {
  /** 새 티켓을 만들어 `ttlSec`초 동안 둡니다. */
  issue(claim: LiveTicketClaim, ttlSec: number): Promise<string>;
  /** 처음 쓰는 유효한 티켓이면 발급 내용, 아니면(만료·이미 씀·모름) null */
  consume(ticket: string): Promise<LiveTicketClaim | null>;
}

export function createLiveTicketStore(redis: Pick<RedisLike, "hset" | "hget" | "hincrby" | "expire" | "del">): LiveTicketStore {
  return {
    async issue(claim, ttlSec) {
      const ticket = randomBytes(32).toString("base64url");
      const key = keyOf(ticket);
      await redis.hset(key, "claim", JSON.stringify(claim));
      await redis.expire(key, Math.max(1, Math.floor(ttlSec)));
      return ticket;
    },
    async consume(ticket) {
      const key = keyOf(ticket);
      const uses = await redis.hincrby(key, "uses", 1);
      const raw = await redis.hget(key, "claim");
      if (raw === null) {
        // 만료됐거나 모르는 티켓. 방금 센 키가 보관 시간 없이 남지 않게 지웁니다.
        await redis.del(key);
        return null;
      }
      if (uses !== 1) {
        return null;
      }
      try {
        const parsed = claimSchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
  };
}

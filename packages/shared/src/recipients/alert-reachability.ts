import { and, gt, inArray, isNull, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DbExecutor } from "../queue/index.js";

// "수신 가능" 계산 (명세 02 F-RCP-03 5번, 부록 B 48번, 회의1202 44번). 이슈 #90이 만들고 #158(`isPushReachable`)·#130·#103이 같은 함수를 씁니다.
//
// 수신 가능 = 로그인이 살아 있고(갱신 토큰이 폐기·만료되지 않음) + 푸시 토큰이 1개 이상 있고 + 그 토큰의 앱에서 알림 권한과 "긴급" 채널이 꺼져 있지 않음.
// 한 사람이 폰을 여러 대 쓰면 하나라도 알림이 켜져 있으면 수신 가능입니다.
// 푸시 토큰 등록·보고는 #97이 만듭니다. 이 함수는 `push_tokens`에 저장된 값을 읽기만 합니다.

export interface AlertReachabilityFacts {
  /** 이 사람의 푸시 토큰들이 보고한 알림 설정 */
  pushTokens: ReadonlyArray<{ isNotificationEnabled: boolean; isEmergencyChannelEnabled: boolean }>;
  /** 살아 있는(폐기·만료되지 않은) 갱신 토큰이 있는지 */
  hasLiveSession: boolean;
}

/** 순수 계산. DB에서 읽은 값으로 수신 가능 여부를 정합니다. */
export function isAlertReachable(facts: AlertReachabilityFacts): boolean {
  return facts.hasLiveSession && facts.pushTokens.some((token) => token.isNotificationEnabled && token.isEmergencyChannelEnabled);
}

const { pushTokens, refreshTokens } = schema;

/**
 * 사용자마다 수신 가능 여부를 DB에서 읽어 `Map<userId, boolean>`으로 돌려줍니다. 토큰이 없는 사용자는 `false`입니다.
 * 만료는 DB 시각(`now()`)으로 잽니다.
 */
export async function loadAlertReachability(db: DbExecutor, userIds: readonly string[]): Promise<Map<string, boolean>> {
  const ids = [...new Set(userIds)];
  const result = new Map<string, boolean>(ids.map((id) => [id, false]));
  if (ids.length === 0) {
    return result;
  }
  const [tokens, sessions] = await Promise.all([
    db
      .select({
        userId: pushTokens.userId,
        isNotificationEnabled: pushTokens.isNotificationEnabled,
        isEmergencyChannelEnabled: pushTokens.isEmergencyChannelEnabled,
      })
      .from(pushTokens)
      .where(inArray(pushTokens.userId, ids)),
    db
      .select({ userId: refreshTokens.userId })
      .from(refreshTokens)
      .where(and(inArray(refreshTokens.userId, ids), isNull(refreshTokens.revokedAt), gt(refreshTokens.expiresAt, sql`now()`)))
      .groupBy(refreshTokens.userId),
  ]);
  const live = new Set(sessions.map((row) => row.userId));
  for (const id of ids) {
    result.set(id, isAlertReachable({ hasLiveSession: live.has(id), pushTokens: tokens.filter((token) => token.userId === id) }));
  }
  return result;
}

/** 사용자 한 명의 수신 가능 여부. */
export async function isUserAlertReachable(db: DbExecutor, userId: string): Promise<boolean> {
  return (await loadAlertReachability(db, [userId])).get(userId) ?? false;
}

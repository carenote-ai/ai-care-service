import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { refreshTokens, users } from "../db/schema/index.js";
import type { DbExecutor } from "../queue/outbox.js";

// 갱신 토큰 만료 예정 목록 (이슈 #82). API(#82)와 정기 워커의 로그인 만료 알림(#153 할 일 6)이 함께 씁니다.
// 처음에는 `backend/api/src/auth/auth.repository.ts`에 있었고, 워커도 쓰도록 #153에서 이곳으로 옮겼습니다(내용은 그대로).

export interface ExpiringRefreshToken {
  userId: string;
  role: (typeof users.$inferSelect)["role"];
  /** 이 사용자의 살아 있는 갱신 토큰 가운데 가장 늦은 만료 시각 */
  expiresAt: Date;
}

/**
 * 갱신 토큰이 곧 만료되는 사용자. 사용자의 살아 있는 토큰 가운데 가장 늦은 만료 시각이 지금부터 `noticeDay`일 안인 활성 계정입니다.
 * (다른 기기에서 계속 쓰고 있어 더 늦게 만료되는 토큰이 있으면 알릴 필요가 없습니다.)
 */
export async function listExpiringRefreshTokens(db: Pick<DbExecutor, "select">, noticeDay: number): Promise<ExpiringRefreshToken[]> {
  const latest = sql<Date>`max(${refreshTokens.expiresAt})`;
  const rows = await db
    .select({ userId: refreshTokens.userId, role: users.role, expiresAt: latest })
    .from(refreshTokens)
    .innerJoin(users, eq(users.id, refreshTokens.userId))
    .where(and(isNull(refreshTokens.revokedAt), gt(refreshTokens.expiresAt, sql`now()`), eq(users.status, "ACTIVE"), isNull(users.deletedAt)))
    .groupBy(refreshTokens.userId, users.role)
    .having(sql`max(${refreshTokens.expiresAt}) <= now() + make_interval(days => ${noticeDay}::int)`)
    .orderBy(latest);
  return rows.map((row) => ({ ...row, expiresAt: new Date(row.expiresAt) }));
}

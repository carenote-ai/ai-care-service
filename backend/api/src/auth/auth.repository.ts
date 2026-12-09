import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

// 로그인·토큰·계정 확인이 읽고 쓰는 쿼리. 시각은 DB 시각(`now()`)으로 잽니다.

/** `DbExecutor`에 삭제가 더해진 모양(연결과 트랜잭션이 모두 만족) */
type DbWriter = DbExecutor & Pick<NodePgDatabase<typeof schema>, "delete">;

const { agencies, pushTokens, recipientAssignments, recipients, refreshTokens, users } = schema;

export interface LoginUser {
  id: string;
  passwordHash: string;
  role: (typeof users.$inferSelect)["role"];
  status: (typeof users.$inferSelect)["status"];
  mustChangePassword: boolean;
  deletedAt: Date | null;
  /** 잠겨 있으면 남은 시간(초, 올림). 잠겨 있지 않으면 0 */
  lockRemainingSec: number;
}

export async function findLoginUser(db: DbExecutor, loginId: string): Promise<LoginUser | null> {
  const [row] = await db
    .select({
      id: users.id,
      passwordHash: users.passwordHash,
      role: users.role,
      status: users.status,
      mustChangePassword: users.mustChangePassword,
      deletedAt: users.deletedAt,
      lockRemainingSec: sql<number>`CASE WHEN ${users.lockedUntil} IS NOT NULL AND ${users.lockedUntil} > now() THEN CEIL(EXTRACT(EPOCH FROM (${users.lockedUntil} - now())))::int ELSE 0 END`,
    })
    .from(users)
    .where(eq(users.loginId, loginId))
    .limit(1);
  return row ?? null;
}

export type LoginAttemptResult =
  /** 이미 잠겨 있어 시도를 세지 않았습니다. 비밀번호를 대조하지 않고 429로 답합니다. */
  | { locked: true; lockRemainingSec: number }
  /** 시도를 셌습니다. 이 시도로 최대치에 이르렀으면 `justLocked`이고, 대조가 끝나기 전부터 다른 요청은 잠겨 있습니다. */
  | { locked: false; failedCount: number; justLocked: boolean };

/**
 * 비밀번호를 대조하기 **전에** 로그인 시도를 한 번 셉니다(실패로 셈). 맞으면 `clearLoginFailures`·`recordLoginSuccess`가 되돌립니다.
 * 행을 잠그고 한 문장으로 읽고 갱신하므로, 동시에 온 요청도 순서대로 세고 최대치에 이른 뒤의 요청은 대조 없이 잠금으로 끝납니다.
 * 그래서 잠금 시간마다 대조되는 비밀번호는 `maxCount`개를 넘지 않습니다.
 * 잠금이 풀린 뒤 첫 시도는 1번째로 다시 셉니다. 이미 잠겨 있으면 횟수도 잠금 시각도 바꾸지 않습니다.
 */
export async function reserveLoginAttempt(
  db: DbExecutor,
  userId: string,
  limits: { maxCount: number; lockMin: number },
): Promise<LoginAttemptResult> {
  const result = await db.execute<{ was_locked: boolean; lock_remaining_sec: number; failed_count: number | null; just_locked: boolean | null }>(sql`
    WITH cur AS (
      SELECT id,
        (locked_until IS NOT NULL AND locked_until > now()) AS was_locked,
        CASE WHEN locked_until IS NOT NULL AND locked_until > now() THEN CEIL(EXTRACT(EPOCH FROM (locked_until - now())))::int ELSE 0 END AS lock_remaining_sec,
        CASE WHEN locked_until IS NOT NULL AND locked_until <= now() THEN 1 ELSE failed_login_count + 1 END AS next_count
      FROM users WHERE id = ${userId} FOR UPDATE
    ), upd AS (
      UPDATE users u SET
        failed_login_count = cur.next_count,
        locked_until = CASE WHEN cur.next_count >= ${limits.maxCount}::int THEN now() + make_interval(mins => ${limits.lockMin}::int) ELSE NULL END
      FROM cur
      WHERE u.id = cur.id AND NOT cur.was_locked
      RETURNING u.failed_login_count AS failed_count, (u.locked_until IS NOT NULL) AS just_locked
    )
    SELECT cur.was_locked, cur.lock_remaining_sec, upd.failed_count, upd.just_locked
    FROM cur LEFT JOIN upd ON true
  `);
  const row = result.rows[0];
  if (!row) {
    return { locked: false, failedCount: 0, justLocked: false };
  }
  if (row.was_locked) {
    return { locked: true, lockRemainingSec: Number(row.lock_remaining_sec) };
  }
  return { locked: false, failedCount: Number(row.failed_count), justLocked: row.just_locked === true };
}

/** 비밀번호가 맞았지만 로그인을 거절할 때(정지, 클라이언트 종류) 미리 센 시도를 되돌립니다. */
export async function clearLoginFailures(db: DbExecutor, userId: string): Promise<void> {
  await db.update(users).set({ failedLoginCount: 0, lockedUntil: null }).where(eq(users.id, userId));
}

/** 로그인에 성공하면 실패 횟수와 잠금을 지우고 마지막 접속을 남깁니다. */
export async function recordLoginSuccess(db: DbExecutor, userId: string): Promise<void> {
  await db.update(users).set({ failedLoginCount: 0, lockedUntil: null, lastSeenAt: sql`now()` }).where(eq(users.id, userId));
}

export async function touchLastSeen(db: DbExecutor, userId: string): Promise<void> {
  await db.update(users).set({ lastSeenAt: sql`now()` }).where(eq(users.id, userId));
}

export interface AccountRow {
  id: string;
  role: (typeof users.$inferSelect)["role"];
  status: (typeof users.$inferSelect)["status"];
  mustChangePassword: boolean;
  deletedAt: Date | null;
}

/** 요청마다 현재 계정 상태와 역할을 읽습니다(S14). 토큰에 담긴 값은 믿지 않습니다. */
export async function findAccount(db: DbExecutor, userId: string): Promise<AccountRow | null> {
  const [row] = await db
    .select({ id: users.id, role: users.role, status: users.status, mustChangePassword: users.mustChangePassword, deletedAt: users.deletedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? null;
}

// ── 갱신 토큰 ──

/** 새 갱신 토큰을 저장합니다. 유효기간은 DB 시각에서 `ttlDay`일 뒤입니다. */
export async function insertRefreshToken(db: DbExecutor, input: { userId: string; tokenHash: string; ttlDay: number }): Promise<Date> {
  const [row] = await db
    .insert(refreshTokens)
    .values({ userId: input.userId, tokenHash: input.tokenHash, expiresAt: sql`now() + make_interval(days => ${input.ttlDay}::int)` })
    .returning({ expiresAt: refreshTokens.expiresAt });
  if (!row) {
    throw new Error("갱신 토큰을 저장하지 못했습니다");
  }
  return row.expiresAt;
}

export interface RefreshTokenRow {
  id: string;
  userId: string;
  revokedAt: Date | null;
  isExpired: boolean;
}

export async function findRefreshToken(db: DbExecutor, tokenHash: string): Promise<RefreshTokenRow | null> {
  const [row] = await db
    .select({
      id: refreshTokens.id,
      userId: refreshTokens.userId,
      revokedAt: refreshTokens.revokedAt,
      isExpired: sql<boolean>`${refreshTokens.expiresAt} <= now()`,
    })
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, tokenHash))
    .limit(1);
  return row ?? null;
}

/**
 * 갱신 토큰을 쓸 때마다 유효기간만 다시 잡습니다(값은 그대로, G-108). 폐기됐거나 이미 만료됐으면 바꾸지 않고 null입니다.
 */
export async function extendRefreshToken(db: DbExecutor, id: string, ttlDay: number): Promise<Date | null> {
  const [row] = await db
    .update(refreshTokens)
    .set({ expiresAt: sql`now() + make_interval(days => ${ttlDay}::int)` })
    .where(and(eq(refreshTokens.id, id), isNull(refreshTokens.revokedAt), gt(refreshTokens.expiresAt, sql`now()`)))
    .returning({ expiresAt: refreshTokens.expiresAt });
  return row?.expiresAt ?? null;
}

/** 이 사용자의 갱신 토큰 하나를 폐기합니다. 이미 폐기됐거나 다른 사용자의 것이면 0입니다. */
export async function revokeRefreshTokenByHash(db: DbExecutor, userId: string, tokenHash: string): Promise<number> {
  const rows = await db
    .update(refreshTokens)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(refreshTokens.userId, userId), eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.revokedAt)))
    .returning({ id: refreshTokens.id });
  return rows.length;
}

/** 이 사용자의 살아 있는 갱신 토큰을 모두 폐기합니다. */
export async function revokeAllRefreshTokens(db: DbExecutor, userId: string): Promise<number> {
  const rows = await db
    .update(refreshTokens)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)))
    .returning({ id: refreshTokens.id });
  return rows.length;
}

/** 로그아웃한 기기의 푸시 토큰을 지웁니다. 다른 사용자의 푸시 토큰은 건드리지 않습니다. */
export async function deletePushToken(db: DbWriter, userId: string, pushTokenId: string): Promise<number> {
  const rows = await db
    .delete(pushTokens)
    .where(and(eq(pushTokens.id, pushTokenId), eq(pushTokens.userId, userId)))
    .returning({ id: pushTokens.id });
  return rows.length;
}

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
export async function listExpiringRefreshTokens(db: DbExecutor, noticeDay: number): Promise<ExpiringRefreshToken[]> {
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

// ── 내 정보 ──

export interface MeRow {
  id: string;
  name: string;
  role: (typeof users.$inferSelect)["role"];
  status: (typeof users.$inferSelect)["status"];
  agencyName: string | null;
  mustChangePassword: boolean;
  /** 반려 사유(#86). 반려되지 않았으면 보통 null */
  rejectedReason: string | null;
}

export async function findMe(db: DbExecutor, userId: string): Promise<MeRow | null> {
  const [row] = await db
    .select({
      id: users.id,
      name: users.name,
      role: users.role,
      status: users.status,
      agencyName: agencies.name,
      mustChangePassword: users.mustChangePassword,
      rejectedReason: users.rejectedReason,
    })
    .from(users)
    .leftJoin(agencies, eq(agencies.id, users.agencyId))
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? null;
}

/** 1·2차로 배정된 (삭제되지 않은) 대상자가 하나라도 있는지. 로그아웃 확인 창에 씁니다(F-AUTH-04 5번). */
export async function hasAlertAssignment(db: DbExecutor, userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: recipientAssignments.id })
    .from(recipientAssignments)
    .innerJoin(recipients, eq(recipients.id, recipientAssignments.recipientId))
    .where(and(eq(recipientAssignments.userId, userId), isNotNull(recipientAssignments.alertPriority), isNull(recipients.deletedAt)))
    .limit(1);
  return row !== undefined;
}

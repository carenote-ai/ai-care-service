import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, eq, gt, inArray, isNotNull, isNull, sql } from "drizzle-orm";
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
// 갱신할 때마다 새 행을 만들고 직전 행에 `rotated_at`을 적습니다(F-AUTH-04 3번, 부록 B 334번).
// 같은 로그인에서 이어진 행은 `session_id`(세션 묶음)와 `session_started_at`(로그인 시각)을 같이 씁니다.

/** 유효기간: 지금에서 `ttlDay`일 뒤와 로그인 시각에서 `sessionMaxDay`일 뒤 가운데 이른 쪽. 갱신으로 최장 세션을 넘기지 않습니다. */
const cappedExpiry = (ttlDay: number, startedAt: ReturnType<typeof sql>, sessionMaxDay: number) =>
  sql`least(now() + make_interval(days => ${ttlDay}::int), ${startedAt} + make_interval(days => ${sessionMaxDay}::int))`;

/** 로그인: 새 세션 묶음의 첫 갱신 토큰을 저장합니다(묶음 ID와 로그인 시각은 DB 기본값). 유효기간은 DB 시각 기준입니다. */
export async function insertRefreshToken(db: DbExecutor, input: { userId: string; tokenHash: string; ttlDay: number; sessionMaxDay: number }): Promise<Date> {
  const [row] = await db
    .insert(refreshTokens)
    .values({ userId: input.userId, tokenHash: input.tokenHash, expiresAt: cappedExpiry(input.ttlDay, sql`now()`, input.sessionMaxDay) })
    .returning({ expiresAt: refreshTokens.expiresAt });
  if (!row) {
    throw new Error("갱신 토큰을 저장하지 못했습니다");
  }
  return row.expiresAt;
}

export interface LockedRefreshToken {
  id: string;
  userId: string;
  sessionId: string;
  sessionStartedAt: Date;
  revokedAt: Date | null;
  rotatedAt: Date | null;
  /** 유효기간이 지났거나 로그인 시각에서 최장 세션이 지났다 */
  isExpired: boolean;
  /** 바뀐 지 유예 시간이 지났다(바뀌지 않은 행은 false) */
  isPastGrace: boolean;
}

/**
 * 갱신 토큰 행을 트랜잭션 안에서 잠가 읽습니다(`FOR UPDATE`). 같은 토큰으로 동시에 온 갱신은 여기서 줄을 서므로,
 * 먼저 온 쪽이 교체를 마친 뒤 다음 쪽은 바뀐 행(`rotatedAt`)을 읽습니다. 교체는 한 번만 일어납니다.
 */
export async function lockRefreshToken(
  tx: DbExecutor,
  tokenHash: string,
  limits: { graceSec: number; sessionMaxDay: number },
): Promise<LockedRefreshToken | null> {
  const [row] = await tx
    .select({
      id: refreshTokens.id,
      userId: refreshTokens.userId,
      sessionId: refreshTokens.sessionId,
      sessionStartedAt: refreshTokens.sessionStartedAt,
      revokedAt: refreshTokens.revokedAt,
      rotatedAt: refreshTokens.rotatedAt,
      isExpired: sql<boolean>`(${refreshTokens.expiresAt} <= now() OR ${refreshTokens.sessionStartedAt} + make_interval(days => ${limits.sessionMaxDay}::int) <= now())`,
      isPastGrace: sql<boolean>`coalesce(${refreshTokens.rotatedAt} + make_interval(secs => ${limits.graceSec}::int) < now(), false)`,
    })
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, tokenHash))
    .limit(1)
    .for("update");
  return row ?? null;
}

/**
 * 잠근 행을 바뀐 것으로 적고, 같은 사용자·묶음·로그인 시각을 이어받은 새 행을 넣습니다. 새 행의 유효기간을 돌려줍니다.
 * 잠근 행이 그사이 바뀌었거나 폐기됐으면(잠금을 거치지 않은 쓰기) 넣지 않고 null입니다.
 */
export async function rotateRefreshToken(
  tx: DbExecutor,
  from: Pick<LockedRefreshToken, "id">,
  input: { tokenHash: string; ttlDay: number; sessionMaxDay: number },
): Promise<Date | null> {
  const marked = await tx
    .update(refreshTokens)
    .set({ rotatedAt: sql`now()` })
    .where(and(eq(refreshTokens.id, from.id), isNull(refreshTokens.rotatedAt), isNull(refreshTokens.revokedAt)))
    .returning({ id: refreshTokens.id });
  if (marked.length === 0) {
    return null;
  }
  // 묶음 ID와 로그인 시각은 직전 행에서 그대로 옮깁니다(앱 쪽 시각으로 바꾸면 마이크로초가 잘림).
  const inserted = await tx.execute<{ expires_at: Date | string }>(sql`
    INSERT INTO refresh_tokens (user_id, token_hash, session_id, session_started_at, expires_at)
    SELECT user_id, ${input.tokenHash}, session_id, session_started_at, ${cappedExpiry(input.ttlDay, sql`session_started_at`, input.sessionMaxDay)}
    FROM refresh_tokens WHERE id = ${from.id}
    RETURNING expires_at`);
  const expiresAt = inserted.rows[0]?.expires_at;
  return expiresAt === undefined ? null : new Date(expiresAt);
}

/** 묶음의 지금 갱신 토큰(바뀌지도 폐기되지도 않았고, 유효기간과 최장 세션 안)의 유효기간. 없으면 null입니다. */
export async function findSessionHeadExpiry(db: DbExecutor, sessionId: string, sessionMaxDay: number): Promise<Date | null> {
  const [row] = await db
    .select({ expiresAt: refreshTokens.expiresAt })
    .from(refreshTokens)
    .where(
      and(
        eq(refreshTokens.sessionId, sessionId),
        isNull(refreshTokens.rotatedAt),
        isNull(refreshTokens.revokedAt),
        gt(refreshTokens.expiresAt, sql`now()`),
        gt(sql`${refreshTokens.sessionStartedAt} + make_interval(days => ${sessionMaxDay}::int)`, sql`now()`),
      ),
    )
    .limit(1);
  return row?.expiresAt ?? null;
}

/** 세션 묶음 하나의 갱신 토큰을 모두(바뀐 행까지) 폐기합니다. 재사용 감지에 씁니다. 폐기한 행 수를 돌려줍니다. */
export async function revokeRefreshSession(db: DbExecutor, sessionId: string): Promise<number> {
  const rows = await db
    .update(refreshTokens)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(refreshTokens.sessionId, sessionId), isNull(refreshTokens.revokedAt)))
    .returning({ id: refreshTokens.id });
  return rows.length;
}

/**
 * 로그아웃: 이 사용자의 갱신 토큰 하나가 속한 세션 묶음을 모두 폐기합니다(그 기기만). 바뀐 직전 값으로 불러도 같은 묶음입니다.
 * 다른 사용자의 토큰이거나 모르는 값이면 0입니다.
 */
export async function revokeRefreshTokenByHash(db: DbExecutor, userId: string, tokenHash: string): Promise<number> {
  const session = db
    .select({ sessionId: refreshTokens.sessionId })
    .from(refreshTokens)
    .where(and(eq(refreshTokens.userId, userId), eq(refreshTokens.tokenHash, tokenHash)));
  const rows = await db
    .update(refreshTokens)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(refreshTokens.userId, userId), inArray(refreshTokens.sessionId, session), isNull(refreshTokens.revokedAt)))
    .returning({ id: refreshTokens.id });
  return rows.length;
}

/** 이 사용자의 살아 있는 갱신 토큰을 모두(모든 세션 묶음, 바뀐 행까지) 폐기합니다. 비밀번호 변경·정지·로그아웃(어느 토큰인지 모를 때)에 씁니다. */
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

// 갱신 토큰 만료 예정 목록은 정기 워커(#153)도 쓰므로 `packages/shared`에 둡니다(공통 함수는 한 곳에).
export { listExpiringRefreshTokens, type ExpiringRefreshToken } from "@ai-care/shared";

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

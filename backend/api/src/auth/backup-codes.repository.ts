import { schema as t } from "@ai-care/shared/db";
import { and, count, eq, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

// 관리자 백업 코드의 DB 읽기·쓰기 (F-AUTH-12, #172). 상태는 조건부 업데이트로만 바꿉니다(`used_at`·`revoked_at`이 비어 있을 때만).

type Tx = Parameters<Parameters<NodePgDatabase<typeof t>["transaction"]>[0]>[0];

/** 백업 코드를 받을 수 있는 계정(활성 관리자, 삭제되지 않음)인지 */
export async function findActiveAdmin(tx: Tx, userId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: t.users.id })
    .from(t.users)
    .where(and(eq(t.users.id, userId), eq(t.users.role, "ADMIN"), eq(t.users.status, "ACTIVE"), isNull(t.users.deletedAt)))
    .limit(1);
  return row !== undefined;
}

/** 같은 계정의 발급이 동시에 돌지 않게 계정 행을 잠급니다. */
export async function lockUser(tx: Tx, userId: string): Promise<void> {
  await tx.execute(sql`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`);
}

/** 아직 쓰지도 폐기하지도 않은 코드를 모두 폐기하고, 폐기한 개수를 돌려줍니다. */
export async function revokeActiveCodes(tx: Tx, userId: string): Promise<number> {
  const rows = await tx
    .update(t.adminBackupCodes)
    .set({ revokedAt: sql`now()` })
    .where(and(eq(t.adminBackupCodes.userId, userId), isNull(t.adminBackupCodes.usedAt), isNull(t.adminBackupCodes.revokedAt)))
    .returning({ id: t.adminBackupCodes.id });
  return rows.length;
}

/** 다음 발급 회차(처음이면 1) */
export async function nextBatchNo(tx: Tx, userId: string): Promise<number> {
  const [row] = await tx
    .select({ max: sql<number | null>`max(${t.adminBackupCodes.batchNo})` })
    .from(t.adminBackupCodes)
    .where(eq(t.adminBackupCodes.userId, userId));
  return Number(row?.max ?? 0) + 1;
}

export async function insertCodes(tx: Tx, userId: string, batchNo: number, codeHashes: readonly string[]): Promise<void> {
  await tx.insert(t.adminBackupCodes).values(codeHashes.map((codeHash) => ({ userId, codeHash, batchNo })));
}

/** 남은(쓰지도 폐기하지도 않은) 코드 개수 */
export async function countRemainingCodes(tx: Tx, userId: string): Promise<number> {
  const [row] = await tx
    .select({ n: count() })
    .from(t.adminBackupCodes)
    .where(and(eq(t.adminBackupCodes.userId, userId), isNull(t.adminBackupCodes.usedAt), isNull(t.adminBackupCodes.revokedAt)));
  return Number(row?.n ?? 0);
}

/** 맞는 코드가 남아 있으면 쓴 것으로 표시하고 그 회차를 돌려줍니다. 없거나 이미 쓰였거나 폐기됐으면 null */
export async function useCode(tx: Tx, userId: string, codeHash: string): Promise<{ batchNo: number } | null> {
  const [row] = await tx
    .update(t.adminBackupCodes)
    .set({ usedAt: sql`now()` })
    .where(
      and(
        eq(t.adminBackupCodes.userId, userId),
        eq(t.adminBackupCodes.codeHash, codeHash),
        isNull(t.adminBackupCodes.usedAt),
        isNull(t.adminBackupCodes.revokedAt),
      ),
    )
    .returning({ batchNo: t.adminBackupCodes.batchNo });
  return row ?? null;
}

export interface ChallengeState {
  userId: string;
  attemptCount: number;
  expiresAt: Date;
  /** DB 시각으로 본 만료 여부 */
  isExpired: boolean;
  isConsumed: boolean;
}

/** 인증번호 요청(`login_challenges`)을 잠그고 읽습니다. 만료는 기기 시각이 아니라 DB 시각으로 봅니다. */
export async function lockChallenge(tx: Tx, challengeId: string): Promise<ChallengeState | null> {
  const [row] = await tx
    .select({
      userId: t.loginChallenges.userId,
      attemptCount: t.loginChallenges.attemptCount,
      expiresAt: t.loginChallenges.expiresAt,
      isExpired: sql<boolean>`${t.loginChallenges.expiresAt} <= now()`,
      isConsumed: sql<boolean>`${t.loginChallenges.consumedAt} IS NOT NULL`,
    })
    .from(t.loginChallenges)
    .where(eq(t.loginChallenges.id, challengeId))
    .for("update");
  return row ?? null;
}

/** 틀린 시도를 하나 셉니다. 센 뒤의 횟수를 돌려줍니다. */
export async function addChallengeAttempt(tx: Tx, challengeId: string): Promise<number> {
  const [row] = await tx
    .update(t.loginChallenges)
    .set({ attemptCount: sql`${t.loginChallenges.attemptCount} + 1` })
    .where(eq(t.loginChallenges.id, challengeId))
    .returning({ attemptCount: t.loginChallenges.attemptCount });
  return row?.attemptCount ?? 0;
}

/** 인증번호 요청을 다 쓴 것으로 표시합니다. 이미 표시돼 있으면 false */
export async function consumeChallenge(tx: Tx, challengeId: string): Promise<boolean> {
  const rows = await tx
    .update(t.loginChallenges)
    .set({ consumedAt: sql`now()` })
    .where(and(eq(t.loginChallenges.id, challengeId), isNull(t.loginChallenges.consumedAt)))
    .returning({ id: t.loginChallenges.id });
  return rows.length === 1;
}

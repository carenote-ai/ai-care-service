import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq, isNull, sql, type AnyColumn } from "drizzle-orm";

// 보호자 초대 코드·연결·가입이 읽고 쓰는 쿼리 (이슈 #119). 시각은 DB 시각(`now()`)으로 잽니다.
// 초대 코드 해시는 찾는 조건으로만 쓰고 돌려주지 않습니다. 보호자의 전화번호는 읽지 않습니다.

const { guardianInvites, guardians, recipients, users } = schema;

/** 커서: 정렬 시각(최신순)과 ID. 시각은 DB가 준 글자(`::text`, 마이크로초) 그대로입니다. */
export interface TimeCursor {
  at: string;
  id: string;
}

function afterCursor(at: AnyColumn, id: AnyColumn, cursor: TimeCursor | undefined) {
  return cursor ? sql`(${at}, ${id}) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)` : undefined;
}

/** 삭제되지 않은 대상자가 있는지 */
export async function recipientExists(db: DbExecutor, recipientId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: recipients.id })
    .from(recipients)
    .where(and(eq(recipients.id, recipientId), isNull(recipients.deletedAt)))
    .limit(1);
  return row !== undefined;
}

// ── 초대 코드 ─────────────────────────────────────────────────────────

/** 초대 코드 한 줄을 넣습니다. 만료 시각은 DB 시각에 `ttlHour`시간을 더한 값입니다. */
export async function insertInvite(db: DbExecutor, values: { recipientId: string; codeHash: string; createdBy: string; ttlHour: number }) {
  const [row] = await db
    .insert(guardianInvites)
    .values({
      recipientId: values.recipientId,
      codeHash: values.codeHash,
      createdBy: values.createdBy,
      expiresAt: sql`now() + make_interval(hours => ${values.ttlHour})`,
    })
    .returning({ id: guardianInvites.id, expiresAt: guardianInvites.expiresAt });
  return row!;
}

/** 대상자의 초대 코드(만든 시각 최신순). `limit + 1`개를 읽어 다음 쪽이 있는지 알립니다. */
export async function listInvites(db: DbExecutor, options: { recipientId: string; cursor?: TimeCursor; limit: number }) {
  return db
    .select({
      id: guardianInvites.id,
      createdAt: guardianInvites.createdAt,
      expiresAt: guardianInvites.expiresAt,
      usedAt: guardianInvites.usedAt,
      cancelledAt: guardianInvites.cancelledAt,
      now: sql<Date | string>`now()`,
      cursorAt: sql<string>`${guardianInvites.createdAt}::text`,
    })
    .from(guardianInvites)
    .where(and(eq(guardianInvites.recipientId, options.recipientId), afterCursor(guardianInvites.createdAt, guardianInvites.id, options.cursor)))
    .orderBy(desc(guardianInvites.createdAt), desc(guardianInvites.id))
    .limit(options.limit + 1);
}

/** 아직 쓰지도 취소하지도 않은 코드만 취소합니다(조건부 업데이트). 바뀌었으면 참입니다. */
export async function cancelInvite(db: DbExecutor, inviteId: string): Promise<boolean> {
  const rows = await db
    .update(guardianInvites)
    .set({ cancelledAt: sql`now()` })
    .where(and(eq(guardianInvites.id, inviteId), isNull(guardianInvites.usedAt), isNull(guardianInvites.cancelledAt)))
    .returning({ id: guardianInvites.id });
  return rows.length > 0;
}

export async function findInvite(db: DbExecutor, inviteId: string) {
  const [row] = await db
    .select({
      id: guardianInvites.id,
      recipientId: guardianInvites.recipientId,
      usedAt: guardianInvites.usedAt,
      cancelledAt: guardianInvites.cancelledAt,
      expiresAt: guardianInvites.expiresAt,
    })
    .from(guardianInvites)
    .where(eq(guardianInvites.id, inviteId))
    .limit(1);
  return row ?? null;
}

/** 해시로 초대 코드를 찾습니다. 삭제된 대상자의 코드는 없는 것으로 봅니다. */
export async function findInviteByHash(db: DbExecutor, codeHash: string) {
  const [row] = await db
    .select({
      id: guardianInvites.id,
      recipientId: guardianInvites.recipientId,
      expiresAt: guardianInvites.expiresAt,
      usedAt: guardianInvites.usedAt,
      cancelledAt: guardianInvites.cancelledAt,
      now: sql<Date | string>`now()`,
    })
    .from(guardianInvites)
    .innerJoin(recipients, and(eq(recipients.id, guardianInvites.recipientId), isNull(recipients.deletedAt)))
    .where(eq(guardianInvites.codeHash, codeHash))
    .limit(1);
  return row ?? null;
}

/** 대기 중인 코드만 "사용됨"으로 바꿉니다(조건부 업데이트). 같은 코드로 동시에 가입해도 한 번만 참입니다. */
export async function consumeInvite(tx: DbExecutor, inviteId: string, userId: string): Promise<boolean> {
  const rows = await tx
    .update(guardianInvites)
    .set({ usedAt: sql`now()`, usedByUserId: userId })
    .where(
      and(
        eq(guardianInvites.id, inviteId),
        isNull(guardianInvites.usedAt),
        isNull(guardianInvites.cancelledAt),
        sql`${guardianInvites.expiresAt} > now()`,
      ),
    )
    .returning({ id: guardianInvites.id });
  return rows.length > 0;
}

// ── 보호자 연결 ───────────────────────────────────────────────────────

/** 연결 중인 보호자(연결 시각 최신순). `limit + 1`개를 읽습니다. */
export async function listGuardians(db: DbExecutor, options: { recipientId: string; cursor?: TimeCursor; limit: number }) {
  return db
    .select({
      id: guardians.id,
      userId: guardians.userId,
      name: users.name,
      relationship: guardians.relationship,
      linkedAt: guardians.linkedAt,
      cursorAt: sql<string>`${guardians.linkedAt}::text`,
    })
    .from(guardians)
    .innerJoin(users, eq(users.id, guardians.userId))
    .where(and(eq(guardians.recipientId, options.recipientId), isNull(guardians.unlinkedAt), afterCursor(guardians.linkedAt, guardians.id, options.cursor)))
    .orderBy(desc(guardians.linkedAt), desc(guardians.id))
    .limit(options.limit + 1);
}

/** 연결 중인 보호자만 끊습니다(조건부 업데이트). 바뀐 행이 없으면 `null`입니다. 행은 지우지 않습니다. */
export async function unlinkGuardian(tx: DbExecutor, guardianId: string): Promise<{ recipientId: string; userId: string } | null> {
  const [row] = await tx
    .update(guardians)
    .set({ unlinkedAt: sql`now()` })
    .where(and(eq(guardians.id, guardianId), isNull(guardians.unlinkedAt)))
    .returning({ recipientId: guardians.recipientId, userId: guardians.userId });
  return row ?? null;
}

export async function guardianExists(db: DbExecutor, guardianId: string): Promise<boolean> {
  return (await findGuardianRecipientId(db, guardianId)) !== null;
}

/** 이 보호자 연결의 대상자. 끊긴 연결도 찾습니다. 없으면 `null`입니다. */
export async function findGuardianRecipientId(db: DbExecutor, guardianId: string): Promise<string | null> {
  const [row] = await db.select({ recipientId: guardians.recipientId }).from(guardians).where(eq(guardians.id, guardianId)).limit(1);
  return row?.recipientId ?? null;
}

/** 보호자가 그 대상자와 연결 중(`unlinked_at`이 null)인지 */
export async function isLinked(db: DbExecutor, values: { recipientId: string; userId: string }): Promise<boolean> {
  const [row] = await db
    .select({ id: guardians.id })
    .from(guardians)
    .where(and(eq(guardians.recipientId, values.recipientId), eq(guardians.userId, values.userId), isNull(guardians.unlinkedAt)))
    .limit(1);
  return row !== undefined;
}

/** 트랜잭션이 끝날 때까지 사용자 행을 잠급니다. 같은 보호자의 추가 연결을 한 줄로 세울 때 씁니다. */
export async function lockUser(tx: DbExecutor, userId: string): Promise<void> {
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
}

export async function insertGuardian(tx: DbExecutor, values: { recipientId: string; userId: string; relationship: string }): Promise<{ id: string }> {
  const [row] = await tx
    .insert(guardians)
    .values({ ...values, linkedAt: sql`now()` })
    .returning({ id: guardians.id });
  return row!;
}

/**
 * 보호자 계정을 만듭니다. 승인 없이 바로 `ACTIVE`이고 소속 기관은 없습니다. 약관 동의 시각은 DB 시각입니다.
 * 로그인 ID가 겹치면 DB의 유일 제약(`users_login_id_key`)이 던집니다.
 */
export async function insertGuardianUser(
  tx: DbExecutor,
  values: { loginId: string; passwordHash: string; name: string; phoneEnc: string; termsVersion: string },
): Promise<{ id: string }> {
  const [row] = await tx
    .insert(users)
    .values({ ...values, role: "GUARDIAN", status: "ACTIVE", agencyId: null, termsAgreedAt: sql`now()` })
    .returning({ id: users.id });
  return row!;
}

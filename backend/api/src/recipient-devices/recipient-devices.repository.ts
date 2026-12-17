import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq, isNull, sql } from "drizzle-orm";

// 대상자 폰·등록 코드가 읽고 쓰는 쿼리 (이슈 #169). 시각은 DB 시각(`now()`)으로 잽니다.
// 응답에 필요한 칸만 고릅니다. 토큰 식별자(`token_id`)는 토큰 확인(`findRecipientDeviceByToken`)에서만 읽습니다.

const { recipientDevices, recipientRegistrationCodes, recipients } = schema;

const LIST_COLUMNS = {
  id: recipientDevices.id,
  recipientId: recipientDevices.recipientId,
  registeredAt: recipientDevices.registeredAt,
  /** 커서용. 마이크로초까지 담은 DB의 글자입니다(JS 시각은 밀리초라 쪽 경계에서 줄을 건너뜁니다). */
  registeredAtText: sql<string>`${recipientDevices.registeredAt}::text`,
  revokedAt: recipientDevices.revokedAt,
  appVersion: recipientDevices.appVersion,
  lastSeenAt: recipientDevices.lastSeenAt,
} as const;

export type RecipientDeviceRow = Awaited<ReturnType<typeof listRecipientDevices>>[number];

export interface RecipientDeviceCursor {
  registeredAt: string;
  id: string;
}

export async function dbNow(db: DbExecutor): Promise<Date> {
  const result = await db.execute<{ now: Date | string }>(sql`SELECT now() AS now`);
  return new Date(result.rows[0]!.now);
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

/** 이 관리자가 이 대상자에게 낸 대기 중 코드를 지금 만료시킵니다. 새 코드를 발급하는 트랜잭션에서 먼저 부릅니다. */
export async function expirePendingCodes(db: DbExecutor, options: { recipientId: string; createdBy: string }): Promise<number> {
  const rows = await db
    .update(recipientRegistrationCodes)
    .set({ expiresAt: sql`now()` })
    .where(
      and(
        eq(recipientRegistrationCodes.recipientId, options.recipientId),
        eq(recipientRegistrationCodes.createdBy, options.createdBy),
        isNull(recipientRegistrationCodes.usedAt),
        sql`${recipientRegistrationCodes.expiresAt} > now()`,
      ),
    )
    .returning({ id: recipientRegistrationCodes.id });
  return rows.length;
}

export async function insertCode(db: DbExecutor, values: { recipientId: string; codeHash: string; createdBy: string; ttlMin: number }) {
  const [row] = await db
    .insert(recipientRegistrationCodes)
    .values({
      recipientId: values.recipientId,
      codeHash: values.codeHash,
      createdBy: values.createdBy,
      expiresAt: sql`now() + make_interval(mins => ${values.ttlMin})`,
    })
    .returning({ id: recipientRegistrationCodes.id, expiresAt: recipientRegistrationCodes.expiresAt, createdAt: recipientRegistrationCodes.createdAt });
  return row!;
}

export async function insertRecipientDevice(db: DbExecutor, values: { recipientId: string; tokenId: string; appVersion: string }) {
  const [row] = await db
    .insert(recipientDevices)
    .values(values)
    .returning({ id: recipientDevices.id, registeredAt: recipientDevices.registeredAt });
  return row!;
}

/** 토큰 확인에 쓰는 행. 대상자가 지워졌는지도 함께 봅니다. */
export async function findRecipientDeviceByToken(db: DbExecutor, recipientDeviceId: string) {
  const [row] = await db
    .select({
      id: recipientDevices.id,
      recipientId: recipientDevices.recipientId,
      tokenId: recipientDevices.tokenId,
      revokedAt: recipientDevices.revokedAt,
      appVersion: recipientDevices.appVersion,
      registeredAt: recipientDevices.registeredAt,
      isRecipientDeleted: sql<boolean>`${recipients.deletedAt} IS NOT NULL`,
    })
    .from(recipientDevices)
    .innerJoin(recipients, eq(recipients.id, recipientDevices.recipientId))
    .where(eq(recipientDevices.id, recipientDeviceId))
    .limit(1);
  return row ?? null;
}

/** 마지막 접속 시각을 적습니다. 끊긴 폰은 적지 않습니다. */
export async function touchLastSeen(db: DbExecutor, recipientDeviceId: string): Promise<void> {
  await db
    .update(recipientDevices)
    .set({ lastSeenAt: sql`now()` })
    .where(and(eq(recipientDevices.id, recipientDeviceId), isNull(recipientDevices.revokedAt)));
}

function afterCursor(cursor: RecipientDeviceCursor | undefined) {
  return cursor ? sql`(${recipientDevices.registeredAt}, ${recipientDevices.id}) < (${cursor.registeredAt}::timestamptz, ${cursor.id}::uuid)` : undefined;
}

/** 대상자 한 명의 대상자 폰(등록 최신순). `limit + 1`개를 읽어 다음 쪽이 있는지 알립니다. */
export async function listRecipientDevices(db: DbExecutor, options: { recipientId: string; cursor?: RecipientDeviceCursor; limit: number }) {
  return db
    .select(LIST_COLUMNS)
    .from(recipientDevices)
    .where(and(eq(recipientDevices.recipientId, options.recipientId), afterCursor(options.cursor)))
    .orderBy(desc(recipientDevices.registeredAt), desc(recipientDevices.id))
    .limit(options.limit + 1);
}

export async function findRecipientDeviceRow(db: DbExecutor, id: string) {
  const [row] = await db.select(LIST_COLUMNS).from(recipientDevices).where(eq(recipientDevices.id, id)).limit(1);
  return row ?? null;
}

/** 연결을 끊습니다. 아직 끊기지 않았을 때만 바뀌는 조건부 업데이트입니다. 바뀐 행이 없으면 null. */
export async function revokeRecipientDevice(db: DbExecutor, id: string, revokedBy: string) {
  const [row] = await db
    .update(recipientDevices)
    .set({ revokedAt: sql`now()`, revokedBy })
    .where(and(eq(recipientDevices.id, id), isNull(recipientDevices.revokedAt)))
    .returning({ id: recipientDevices.id, recipientId: recipientDevices.recipientId, revokedAt: recipientDevices.revokedAt });
  return row ? { id: row.id, recipientId: row.recipientId, revokedAt: row.revokedAt as Date } : null;
}

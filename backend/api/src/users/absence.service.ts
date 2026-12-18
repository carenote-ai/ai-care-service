import type { UserAbsence, UserAbsenceRequest } from "@ai-care/contracts";
import { createAuditLog, validationFailed } from "@ai-care/shared";
import { createAuditStore, schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { eq, inArray, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

// 담당자 부재 `GET`·`PUT`·`DELETE /users/me/absence` (명세 02 F-RCP-06, 06장 2-1, 07장 `user_absences`, v0.12 `[제안]`, 부록 B 101번, #194).
// 역할(생활지원사·사회복지사)은 라우터가 봅니다. 본인 것만 읽고 바꿉니다.
// 사용자당 진행 중이거나 예정인 부재는 1건이라 행은 사용자마다 하나입니다(기본 키 `user_id`). 끝난 행은 조회 때 없는 것으로 봅니다(자동 해제).
// 설정·해제는 같은 트랜잭션에서 감사 로그(`ABSENCE_SET`·`ABSENCE_CLEARED`, F-OPS-05, 부록 B 228번)에 남깁니다. 감사 로그에는 기간 값을 싣지 않습니다.

const { userAbsences } = schema;

type Db = NodePgDatabase<typeof schema>;

async function dbNow(db: DbExecutor): Promise<Date> {
  const result = await db.execute<{ now: Date | string }>(sql`SELECT now() AS now`);
  return new Date(result.rows[0]!.now);
}

/** 서버 시각 기준의 응답 모양. 끝난 부재는 `null`입니다. 시각은 한국 시간 오프셋으로 냅니다(06장 "한국 시간"). */
export function absenceOf(row: { startsAt: Date; endsAt: Date } | undefined, now: Date): UserAbsence | null {
  if (!row || row.endsAt.getTime() <= now.getTime()) {
    return null;
  }
  return { startsAt: kstIso(row.startsAt), endsAt: kstIso(row.endsAt), isActive: row.startsAt.getTime() <= now.getTime() };
}

/** `2026-12-20T09:00:00+09:00` 모양. 밀리초는 버립니다. */
export function kstIso(at: Date): string {
  const kst = new Date(at.getTime() + 9 * 60 * 60 * 1000);
  return `${kst.toISOString().slice(0, 19)}+09:00`;
}

async function readAbsence(db: DbExecutor, userId: string): Promise<{ startsAt: Date; endsAt: Date } | undefined> {
  const [row] = await db.select({ startsAt: userAbsences.startsAt, endsAt: userAbsences.endsAt }).from(userAbsences).where(eq(userAbsences.userId, userId)).limit(1);
  return row;
}

export function createAbsenceService(db: Db) {
  const audit = (store: Parameters<typeof createAuditStore>[0]) => createAuditLog({ store: createAuditStore(store) });

  return {
    /** 내 진행 중이거나 예정인 부재. 없으면 `null`. */
    async get(userId: string): Promise<UserAbsence | null> {
      return absenceOf(await readAbsence(db, userId), await dbNow(db));
    },

    /**
     * 부재 기간을 설정합니다. 이미 있으면 바꿉니다. 끝이 시작보다 앞서는 것은 contracts가 막고(400),
     * 끝이 지금(DB 시각)보다 앞서거나 같으면 여기서 400 `VALIDATION_FAILED`(`endsAt`·`past`)입니다.
     */
    async set(userId: string, body: UserAbsenceRequest, traceId: string): Promise<UserAbsence> {
      const startsAt = new Date(body.startsAt);
      const endsAt = new Date(body.endsAt);
      return db.transaction(async (tx) => {
        const now = await dbNow(tx);
        if (endsAt.getTime() <= now.getTime()) {
          throw validationFailed([{ field: "endsAt", reason: "past" }]);
        }
        await tx
          .insert(userAbsences)
          .values({ userId, startsAt, endsAt })
          .onConflictDoUpdate({ target: userAbsences.userId, set: { startsAt, endsAt, createdAt: sql`now()` } });
        await audit(tx).record({ action: "ABSENCE_SET", actor: { type: "USER", id: userId }, targetId: userId, result: "SUCCESS", traceId });
        return absenceOf({ startsAt, endsAt }, now)!;
      });
    },

    /** 부재를 해제합니다. 진행 중이거나 예정인 부재가 없었으면 아무것도 바꾸지 않고 감사 로그도 남기지 않습니다. */
    async clear(userId: string, traceId: string): Promise<void> {
      await db.transaction(async (tx) => {
        const now = await dbNow(tx);
        const removed = await tx.delete(userAbsences).where(eq(userAbsences.userId, userId)).returning({ startsAt: userAbsences.startsAt, endsAt: userAbsences.endsAt });
        if (absenceOf(removed[0], now)) {
          await audit(tx).record({ action: "ABSENCE_CLEARED", actor: { type: "USER", id: userId }, targetId: userId, result: "SUCCESS", traceId });
        }
      });
    },
  };
}

/** 배정 탭(`AD-042`)의 부재 표시용: 그 사용자들의 진행 중이거나 예정인 부재. 없는 사용자는 맵에 없습니다. */
export async function listAbsences(db: DbExecutor, userIds: readonly string[]): Promise<Map<string, UserAbsence>> {
  const result = new Map<string, UserAbsence>();
  if (userIds.length === 0) {
    return result;
  }
  const now = await dbNow(db);
  const rows = await db
    .select({ userId: userAbsences.userId, startsAt: userAbsences.startsAt, endsAt: userAbsences.endsAt })
    .from(userAbsences)
    .where(inArray(userAbsences.userId, [...userIds]));
  for (const row of rows) {
    const absence = absenceOf(row, now);
    if (absence) {
      result.set(row.userId, absence);
    }
  }
  return result;
}

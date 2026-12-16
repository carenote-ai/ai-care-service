import { and, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DbExecutor } from "../queue/index.js";

// "오래 접속하지 않음" 계산 (명세 02 F-AUTH-06 6번, 부록 B 78번, 회의1202 44번). 이슈 #97이 만들고 `AD-010` 표시(#191)가 씁니다.
// 마지막 접속이 `auth.inactive_warn_day`일을 넘었거나 접속한 기록이 없으면 해당합니다. 시각은 DB의 `now()`로 잽니다.
// 누구를 볼지(1·2차 담당자)는 부르는 쪽이 `findAlertAssignees`로 고릅니다.

const { users } = schema;

/** `userIds` 가운데 오래 접속하지 않은 사람. `inactiveDays`는 설정 `auth.inactive_warn_day`입니다. */
export async function loadLongInactiveUserIds(db: DbExecutor, userIds: readonly string[], inactiveDays: number): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        inArray(users.id, [...userIds]),
        or(isNull(users.lastSeenAt), lt(users.lastSeenAt, sql`now() - make_interval(days => ${inactiveDays})`)),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

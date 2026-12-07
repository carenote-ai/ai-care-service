import type { IncidentType } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import type { DbExecutor } from "../queue/outbox.js";
import { kstDateKey } from "./kst.js";

// 사건 화면 표시 번호 `{종류}-{한국 시간 YYYYMMDD}-{그날 순번 4자리}` (명세 F-INC-01 7번, 부록 B 243번, G-114).
// 순번은 종류와 테스트 여부를 가리지 않고 날짜별로 1부터입니다. 같은 트랜잭션에서 날짜별 잠금으로 정하고,
// `display_no` 유일 제약에 걸리면 다시 정합니다. 낙상(#100)·누움(#174)·도움 요청(#170)이 모두 이 함수를 씁니다.

export const DISPLAY_NO_KIND = {
  FALL: "FALL",
  LYING_LONG: "LYING",
  HELP_REQUEST: "HELP",
} as const satisfies Record<IncidentType, string>;

const SEQ_DIGITS = 4;

export function formatDisplayNo(type: IncidentType, dateKey: string, seq: number): string {
  if (!Number.isInteger(seq) || seq < 1) {
    throw new Error("표시 번호의 순번은 1 이상의 정수여야 합니다");
  }
  return `${DISPLAY_NO_KIND[type]}-${dateKey}-${String(seq).padStart(SEQ_DIGITS, "0")}`;
}

/** 표시 번호의 순번. 형식이 다르면 null. */
export function parseDisplaySeq(displayNo: string): number | null {
  const match = /^[A-Z]+-\d{8}-(\d{4,})$/.exec(displayNo);
  return match ? Number(match[1]) : null;
}

/** 한 트랜잭션 동안 그 날짜의 순번을 혼자 정하도록 잠급니다. 커밋·되돌리기 때 풀립니다. */
async function lockDate(tx: DbExecutor, dateKey: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`incident_display_no:${dateKey}`}, 0))`);
}

async function nextSeq(tx: DbExecutor, dateKey: string): Promise<number> {
  const pattern = `^[A-Z]+-${dateKey}-[0-9]{4,}$`;
  const result = await tx.execute<{ max: number | null }>(
    sql`SELECT max(split_part(display_no, '-', 3)::int) AS max FROM incidents WHERE display_no ~ ${pattern}`,
  );
  return (result.rows[0]?.max ?? 0) + 1;
}

function isDisplayNoConflict(error: unknown): boolean {
  const e = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const code = e.code ?? e.cause?.code;
  const constraint = e.constraint ?? e.cause?.constraint;
  return code === "23505" && constraint === "incidents_display_no_key";
}

/**
 * 그날 다음 순번으로 표시 번호를 정해 `insert`에 넘깁니다. `at`은 서버가 받은 시각입니다.
 * `insert`가 `display_no` 유일 제약에 걸리면 세이브포인트로 되돌리고 순번을 다시 읽어 한 번 더 넣습니다.
 * 날짜 잠금 아래에서는 걸리지 않으므로, 두 번째도 걸리면 잠금 없이 번호를 넣은 코드가 있다는 뜻이라 그대로 던집니다.
 */
export async function insertWithDisplayNo<T>(
  tx: DbExecutor,
  type: IncidentType,
  at: Date,
  insert: (displayNo: string) => Promise<T>,
): Promise<T> {
  const dateKey = kstDateKey(at);
  await lockDate(tx, dateKey);
  for (let attempt = 1; ; attempt += 1) {
    const displayNo = formatDisplayNo(type, dateKey, await nextSeq(tx, dateKey));
    await tx.execute(sql`SAVEPOINT incident_display_no`);
    try {
      const value = await insert(displayNo);
      await tx.execute(sql`RELEASE SAVEPOINT incident_display_no`);
      return value;
    } catch (error) {
      await tx.execute(sql`ROLLBACK TO SAVEPOINT incident_display_no`);
      if (attempt >= 2 || !isDisplayNoConflict(error)) {
        throw error;
      }
    }
  }
}

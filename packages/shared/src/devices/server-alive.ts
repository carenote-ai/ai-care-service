import { and, asc, desc, gte, lt } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { Logger } from "../logger.js";
import type { DbExecutor } from "../queue/index.js";
import type { TimeRange } from "./device-uptime.js";

// 서버 생존 신호와 꺼져 있던 시간 (명세 02 F-DEV-04 "개발 환경에서 서버가 꺼져 있던 시간은 가동률 계산에서 뺍니다", 이슈 #766).
// - 서버 프로세스가 `report.server_alive_interval_sec`마다 `server_alive_marks`에 DB 시각을 남깁니다.
// - 신호 사이가 `report.server_down_gap_sec`보다 길면 그 사이를 서버가 꺼져 있던 시간으로 보고, `computeRecipientDayStats`의 `excludedRanges`로 넘깁니다.
// - 신호가 하나도 없거나 구간 앞뒤 신호가 없으면(처음 켠 때, 아직 다음 신호 전) 꺼진 시간을 알 수 없으므로 빼지 않습니다.
// - API와 워커가 따로 떠도 어느 프로세스든 신호가 있으면 서버가 살아 있던 것으로 봅니다. 서버 전체가 꺼진 시간만 뺍니다.

const { serverAliveMarks } = schema;

/** 생존 신호 한 줄을 남깁니다. 시각은 DB 시각입니다(공통 규약 5-4). */
export async function recordServerAlive(db: Pick<DbExecutor, "insert">, processId: string): Promise<void> {
  await db.insert(serverAliveMarks).values({ processId });
}

export interface ServerAliveTicker {
  stop(): Promise<void>;
}

/** 켜질 때 한 번, 그 뒤 `intervalSec`마다 생존 신호를 남깁니다. 기록에 실패해도 서버는 계속 돌고 다음 주기에 다시 남깁니다. */
export function startServerAliveTicker(options: { db: Pick<DbExecutor, "insert">; processId: string; intervalSec: number; logger: Logger }): ServerAliveTicker {
  let stopped = false;
  let pending: Promise<void> = Promise.resolve();
  const beat = (): Promise<void> =>
    recordServerAlive(options.db, options.processId).catch((error: unknown) => {
      options.logger.warn("서버 생존 신호를 남기지 못함, 다음 주기에 다시 함", { reason: error instanceof Error ? error.name : "UNKNOWN" });
    });
  pending = beat();
  const timer = setInterval(() => {
    if (!stopped) {
      pending = pending.then(beat);
    }
  }, options.intervalSec * 1000);
  timer.unref();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await pending;
    },
  };
}

/**
 * `[from, to)`와 겹치는, 서버가 꺼져 있던 시간. 구간 앞의 마지막 신호와 뒤의 첫 신호까지 보고 이어 붙입니다.
 * 반환 구간은 두 신호 사이(앞 신호 포함, 뒤 신호 미포함)이며 `from`·`to`로 자르지 않습니다. 자르는 일은 `computeDeviceDayStats`가 합니다.
 */
export async function findServerDownRanges(db: Pick<DbExecutor, "select">, input: { from: Date; to: Date; gapSec: number }): Promise<TimeRange[]> {
  const [before] = await db.select({ at: serverAliveMarks.aliveAt }).from(serverAliveMarks).where(lt(serverAliveMarks.aliveAt, input.from)).orderBy(desc(serverAliveMarks.aliveAt)).limit(1);
  const inside = await db
    .select({ at: serverAliveMarks.aliveAt })
    .from(serverAliveMarks)
    .where(and(gte(serverAliveMarks.aliveAt, input.from), lt(serverAliveMarks.aliveAt, input.to)))
    .orderBy(asc(serverAliveMarks.aliveAt));
  const [after] = await db.select({ at: serverAliveMarks.aliveAt }).from(serverAliveMarks).where(gte(serverAliveMarks.aliveAt, input.to)).orderBy(asc(serverAliveMarks.aliveAt)).limit(1);
  const marks = [before, ...inside, after].filter((row): row is { at: Date } => row !== undefined).map((row) => row.at);
  const ranges: TimeRange[] = [];
  for (let index = 1; index < marks.length; index += 1) {
    const previous = marks[index - 1]!;
    const next = marks[index]!;
    if (next.getTime() - previous.getTime() > input.gapSec * 1000) {
      ranges.push({ from: previous, to: next });
    }
  }
  return ranges;
}

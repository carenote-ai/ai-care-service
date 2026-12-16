import { and, eq, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { schema } from "../db/index.js";
import { jobRuns } from "../db/schema/index.js";
import type { Logger } from "../logger.js";

// 정기 작업 실행 기록 (명세 02 F-OPS-04 4·5번, 7장 4-8 `job_runs`, 이슈 #153 할 일 4·5).
// 하루 한 번 도는 작업(일일 리포트 등록, 토큰 만료 알림, 보존 기간 삭제)이 워커가 여러 대이거나 다시 켜져도 한 번만 돌게 합니다.
// (작업 이름, 날짜) 행을 먼저 넣은 워커만 실행합니다. 유일 제약(`job_runs_job_name_run_date_key`)이 동시에 넣는 것을 막습니다.
// 시각은 DB 시각(`now()`)으로 남깁니다(공통 규약 5-4).
// 로그의 작업 이름 키는 `job`입니다. 공통 로거가 `name`으로 끝나는 키(`jobName`)의 값을 가리기 때문입니다(공통 규약 10).
//
// 실행 중 실패하면 행을 지워 선점을 풉니다. 다음 호출이 같은 날짜를 다시 실행할 수 있게 하려는 것입니다.
// 워커가 실행 도중 죽으면 끝난 시각이 빈 행이 남고, 그 작업·날짜는 다시 돌지 않습니다.
// 오래 끝나지 않은 행을 넘겨받는 기준 시간은 설정 키가 없어 넣지 않았습니다(#153 PR 본문에 적음).

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** 정기 작업 이름. 이 값이 `job_runs.job_name`에 들어갑니다. 명세에 이름이 없어 #153이 정했습니다. */
export const JOB_NAMES = {
  /** 일일 리포트 생성 작업 등록 (할 일 2번) */
  DAILY_REPORT: "DAILY_REPORT",
  /** 갱신 토큰 만료 3일 전 알림 (할 일 6번) */
  SESSION_EXPIRING_NOTICE: "SESSION_EXPIRING_NOTICE",
  /** 보존 기간 삭제 (할 일 7번) */
  RETENTION_CLEANUP: "RETENTION_CLEANUP",
  /** 전달 기록이 없는 승인 보고서의 전달 작업 재등록 (#143 할 일 9번) */
  REPORT_DELIVERY_REQUEUE: "REPORT_DELIVERY_REQUEUE",
} as const;

/** `job_runs.result`에 넣는 처리 결과. 개수와 ID 같은 값만 넣고 개인정보는 넣지 않습니다. */
export type JobResult = Record<string, unknown>;

export type JobRunOutcome<R extends JobResult> =
  /** 이 호출이 실행을 마침 */
  | { status: "done"; result: R }
  /** 다른 워커가 이미 실행했거나 실행 중이어서 건너뜀 */
  | { status: "skipped" }
  /** 실행 중 실패해 선점을 풂. 다음 호출이 다시 실행함 */
  | { status: "failed" };

export interface RunDailyJobInput<R extends JobResult> {
  db: Pick<NodePgDatabase<typeof schema>, "insert" | "update" | "delete">;
  logger: Logger;
  /** 보통 `JOB_NAMES`의 값. 시험에서는 다른 이름을 씁니다. */
  jobName: string;
  /** 이 실행이 맡는 날짜 `YYYY-MM-DD`. 한국 시간 기준 날짜를 부르는 쪽이 정합니다. */
  runDate: string;
  traceId?: string;
  /** 실제 작업. 결과는 `job_runs.result`와 로그에 그대로 남습니다. */
  run: () => Promise<R>;
}

/**
 * (작업 이름, 날짜)로 실행을 선점하고, 선점했을 때만 `run`을 실행합니다.
 * 이미 행이 있으면 `skipped`, 실행 중 오류가 나면 행을 지우고 `failed`를 돌려줍니다(던지지 않음).
 * 날짜 형식이 틀리면 기록하지 않고 던집니다.
 */
export async function runDailyJob<R extends JobResult>(input: RunDailyJobInput<R>): Promise<JobRunOutcome<R>> {
  const { db, jobName, runDate } = input;
  assertDateOnly(runDate);
  const logger = input.traceId ? input.logger.child({ traceId: input.traceId }) : input.logger;

  const [claim] = await db
    .insert(jobRuns)
    .values({ jobName, runDate, startedAt: sql`now()` })
    .onConflictDoNothing({ target: [jobRuns.jobName, jobRuns.runDate] })
    .returning({ id: jobRuns.id });
  if (!claim) {
    logger.debug("이미 실행했거나 실행 중인 정기 작업이라 건너뜀", { job: jobName, runDate });
    return { status: "skipped" };
  }

  let result: R;
  try {
    result = await input.run();
  } catch (error) {
    // 오류 메시지 원문에는 개인정보가 섞일 수 있어 오류 종류만 남깁니다(공통 규약 10).
    logger.error("정기 작업이 실패해 선점을 풂", { job: jobName, runDate, reason: errorKind(error) });
    await releaseClaim(input, claim.id, logger);
    return { status: "failed" };
  }

  try {
    await db.update(jobRuns).set({ finishedAt: sql`now()`, result }).where(eq(jobRuns.id, claim.id));
  } catch (error) {
    // 작업은 이미 끝났으므로 결과를 못 남겨도 성공으로 봅니다. 행은 끝난 시각 없이 남아 같은 날 다시 돌지 않습니다.
    logger.error("정기 작업은 끝났지만 실행 기록을 남기지 못함", { job: jobName, runDate, reason: errorKind(error), result });
    return { status: "done", result };
  }
  logger.info("정기 작업을 마침", { job: jobName, runDate, result });
  return { status: "done", result };
}

async function releaseClaim(input: Pick<RunDailyJobInput<JobResult>, "db" | "jobName" | "runDate">, id: string, logger: Logger): Promise<void> {
  try {
    await input.db.delete(jobRuns).where(and(eq(jobRuns.id, id), isNull(jobRuns.finishedAt)));
  } catch (error) {
    logger.error("정기 작업 선점을 풀지 못함, 같은 날짜는 다시 돌지 않음", { job: input.jobName, runDate: input.runDate, reason: errorKind(error) });
  }
}

function assertDateOnly(value: string): void {
  if (!DATE_ONLY.test(value) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) {
    throw new Error("정기 작업 날짜는 YYYY-MM-DD 형식이어야 합니다");
  }
}

function errorKind(error: unknown): string {
  return error instanceof Error ? error.name : "UNKNOWN";
}

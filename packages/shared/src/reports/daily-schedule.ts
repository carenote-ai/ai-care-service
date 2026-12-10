import { randomUUID } from "node:crypto";
import { idempotencyKey } from "@ai-care/contracts";
import { and, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import * as schema from "../db/schema/index.js";
import { JOB_NAMES, runDailyJob, type JobRunOutcome } from "../jobs/job-runs.js";
import type { Logger } from "../logger.js";
import type { Outbox, OutboxDatabase } from "../queue/outbox.js";
import { enqueueDailyReport } from "./enqueue.js";

// 일일 리포트 정해진 시각 등록과 보충 (명세 02 F-OPS-04 2번, 04 F-RPT-01 1·2번, 이슈 #153 할 일 2).
// 매일 `report.daily_batch_time`(한국 시간)이 지나면 `job_runs`의 `DAILY_REPORT`로 하루 한 번만,
// 최근 `DAILY_REPORT_BACKFILL_DAY`일 가운데 아직 보고서가 없는 (대상자, 날짜)마다 `REPORT_GENERATE`(판 1)를 보고서 큐에 넣습니다.
// 전날분 등록과 "그 시각에 꺼져 있었으면 켜질 때 보충"을 한 번의 같은 동작으로 합니다. 켜질 때 한 번 돌고, 그 뒤 다음 배치 시각마다 돕니다.
// 운영 시간 값(09:00, 18:00)은 쓰지 않습니다(`009`).
//
// 빼는 것:
// - `ACTIVE`가 아니거나 지운 대상자, 그 날짜가 끝난 뒤에 등록한 대상자
// - 이미 일일 리포트 행이 있는 날짜(판과 상태는 따지지 않음. 재생성은 판을 올려 따로 넣음, F-RPT-10)
// - 판 1 생성 메시지를 이미 처리한 날짜(`processed_messages`). 자료가 없어 만들지 않은 날(F-RPT-01 3번)을 날마다 다시 넣지 않으려는 것입니다.
// 아직 처리되지 않은 메시지가 큐에 있는 날짜는 다시 넣을 수 있지만, 중복 방지 키가 같아 한 번만 처리됩니다.
//
// 아웃박스에 행만 쓰고 SQS로는 보내지 않아도 됩니다. 정기 워커(`WORKER_QUEUES=report`)는 보내는 권한이 없어 API의 재발송이 보냅니다(worker-queues.ts).

const { recipients, reports, processedMessages } = schema;

/**
 * 보충할 날 수. 명세 F-RPT-01 2번·F-OPS-04 2번의 "최근 7일"입니다(`[제안]`).
 * 설정 키가 없어 코드에 두었습니다. 키를 만들지는 #153 PR 본문에서 확인합니다.
 */
export const DAILY_REPORT_BACKFILL_DAY = 7;

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** 한국 시간 날짜 `YYYY-MM-DD`. 한국은 서머타임이 없어 +9시간으로 셉니다. */
export function kstDateOf(at: Date): string {
  return new Date(at.getTime() + KST_OFFSET_MS).toISOString().slice(0, 10);
}

/** `YYYY-MM-DD`에 날 수를 더한 날짜 */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** 한국 시간 날짜와 `HH:mm`이 가리키는 시각 */
export function kstInstant(date: string, time: string): Date {
  const match = BATCH_TIME.exec(time);
  if (!match) {
    throw new Error("시각은 HH:mm 형식이어야 합니다");
  }
  return new Date(Date.parse(`${date}T${match[1]}:${match[2]}:00Z`) - KST_OFFSET_MS);
}

/** 오늘(한국 시간)의 배치 시각이 지났는지 */
export function isPastDailyBatchTime(now: Date, batchTime: string): boolean {
  return now.getTime() >= kstInstant(kstDateOf(now), batchTime).getTime();
}

/** 다음 배치 시각까지 남은 밀리초. 오늘 시각이 지났으면 내일 시각까지입니다. */
export function msUntilNextDailyBatch(now: Date, batchTime: string): number {
  const today = kstDateOf(now);
  const todayAt = kstInstant(today, batchTime);
  const next = now.getTime() < todayAt.getTime() ? todayAt : kstInstant(addDays(today, 1), batchTime);
  return next.getTime() - now.getTime();
}

/** 보충 대상 날짜: 오늘(한국 시간) 전날부터 `DAILY_REPORT_BACKFILL_DAY`일, 오래된 날짜부터 */
export function backfillDates(today: string): string[] {
  return Array.from({ length: DAILY_REPORT_BACKFILL_DAY }, (_, index) => addDays(today, index - DAILY_REPORT_BACKFILL_DAY));
}

export interface MissingDailyReport {
  recipientId: string;
  date: string;
}

/** 날짜들 가운데 아직 일일 리포트가 없고 판 1 생성 메시지도 처리하지 않은 (대상자, 날짜) */
export async function findMissingDailyReports(db: Pick<OutboxDatabase, "select">, dates: readonly string[]): Promise<MissingDailyReport[]> {
  if (dates.length === 0) {
    return [];
  }
  const sorted = [...dates].sort();
  const active = await db
    .select({ id: recipients.id, createdAt: recipients.createdAt })
    .from(recipients)
    .where(and(eq(recipients.status, "ACTIVE"), isNull(recipients.deletedAt)));
  if (active.length === 0) {
    return [];
  }
  const ids = active.map((row) => row.id);
  const existing = await db
    .select({ recipientId: reports.recipientId, reportDate: reports.reportDate })
    .from(reports)
    .where(and(eq(reports.type, "DAILY"), inArray(reports.recipientId, ids), gte(reports.reportDate, sorted[0]!), lte(reports.reportDate, sorted.at(-1)!)));
  const hasReport = new Set(existing.map((row) => `${row.recipientId}:${row.reportDate}`));

  const candidates: MissingDailyReport[] = [];
  for (const date of sorted) {
    // 그 날짜가 끝나기 전에 등록한 대상자만 봅니다.
    const dayEnd = kstInstant(addDays(date, 1), "00:00").getTime();
    for (const row of active) {
      if (row.createdAt.getTime() < dayEnd && !hasReport.has(`${row.id}:${date}`)) {
        candidates.push({ recipientId: row.id, date });
      }
    }
  }
  if (candidates.length === 0) {
    return [];
  }
  const keys = candidates.map((item) => idempotencyKey.reportGenerateDaily(item.recipientId, item.date, 1));
  const processed = await db.select({ key: processedMessages.idempotencyKey }).from(processedMessages).where(inArray(processedMessages.idempotencyKey, keys));
  const done = new Set(processed.map((row) => row.key));
  return candidates.filter((_, index) => !done.has(keys[index]!));
}

export interface DailyReportJobResult extends Record<string, unknown> {
  /** 보충 대상 첫 날짜와 끝 날짜 */
  fromDate: string;
  toDate: string;
  /** 보고서 큐에 넣은 작업 수 */
  enqueued: number;
  /** 작업을 넣은 날짜 수 */
  dateCount: number;
}

export interface DailyReportJobDeps {
  db: OutboxDatabase;
  outbox: Outbox;
  config: Pick<DetectionConfig, "report">;
  logger: Logger;
  now?: () => Date;
}

/**
 * 배치 시각이 지났으면 오늘 날짜의 `DAILY_REPORT` 실행을 선점하고 빠진 보고서 작업을 넣습니다.
 * 시각 전이면 `not_yet`, 다른 워커가 이미 했으면 `skipped`입니다.
 */
export async function runDailyReportJob(deps: DailyReportJobDeps): Promise<JobRunOutcome<DailyReportJobResult> | { status: "not_yet" }> {
  const now = (deps.now ?? (() => new Date()))();
  if (!isPastDailyBatchTime(now, deps.config.report.daily_batch_time)) {
    return { status: "not_yet" };
  }
  const today = kstDateOf(now);
  const traceId = randomUUID();
  return runDailyJob({
    db: deps.db,
    logger: deps.logger,
    jobName: JOB_NAMES.DAILY_REPORT,
    runDate: today,
    traceId,
    run: async () => {
      const dates = backfillDates(today);
      const missing = await findMissingDailyReports(deps.db, dates);
      for (const item of missing) {
        await enqueueDailyReport(deps.outbox, { recipientId: item.recipientId, date: item.date, revision: 1, traceId });
      }
      return {
        fromDate: dates[0]!,
        toDate: dates.at(-1)!,
        enqueued: missing.length,
        dateCount: new Set(missing.map((item) => item.date)).size,
      };
    },
  });
}

export interface DailyReportScheduler {
  stop(): Promise<void>;
}

/**
 * 켜질 때 한 번, 그 뒤 다음 배치 시각마다 `runDailyReportJob`을 부릅니다.
 * 실패해도 던지지 않고 다음 시각에 다시 돕니다. 실패한 날의 빠진 날짜는 다음 실행의 보충이 채웁니다.
 */
export function startDailyReportScheduler(deps: DailyReportJobDeps): DailyReportScheduler {
  const now = deps.now ?? (() => new Date());
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let running: Promise<void> = Promise.resolve();

  const tick = async (): Promise<void> => {
    try {
      await runDailyReportJob({ ...deps, now });
    } catch (error) {
      deps.logger.error("일일 리포트 작업 등록이 실패함, 다음 배치 시각에 다시 함", { job: JOB_NAMES.DAILY_REPORT, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  };
  const schedule = (): void => {
    if (stopped) {
      return;
    }
    // 타이머가 시각보다 조금 일찍 깨면 `not_yet`으로 끝나고, 남은 시간만큼 다시 기다립니다.
    timer = setTimeout(() => {
      running = tick().then(schedule);
    }, msUntilNextDailyBatch(now(), deps.config.report.daily_batch_time));
    timer.unref();
  };

  running = tick().then(schedule);
  return {
    async stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
      }
      await running;
    },
  };
}

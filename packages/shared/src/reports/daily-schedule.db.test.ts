import { idempotencyKey } from "@ai-care/contracts";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { jobRuns, outboxMessages, processedMessages, recipients, reports } from "../db/schema/index.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createRecipient, createUser } from "../queue/test-fixtures.js";
import { startDailyJobScheduler } from "../jobs/scheduler.js";
import { findMissingDailyReports, runDailyReportJob } from "./daily-schedule.js";

// 이슈 #153 할 일 2·4·5: 배치 시각이 지나면 하루 한 번, 최근 7일 가운데 빠진 (대상자, 날짜)마다 REPORT_GENERATE를 보고서 큐에 넣습니다.
// 완료 조건: 배치 시각에 서버가 꺼져 있었어도 켜진 뒤 전날 보고서 작업이 들어가고, 같은 날짜의 작업이 두 번 등록되지 않는다.

const batchConfig = { report: { ...config.report, daily_batch_time: "10:00" } };
/** 한국 시간 `date`의 `HH:mm` */
const kst = (date: string, time: string) => new Date(`${date}T${time}:00+09:00`);

describe.skipIf(!TEST_DB_URL)("일일 리포트 정해진 시각 등록과 보충 (#153)", () => {
  let env: QueueTestEnv;
  let agencyId: string;

  beforeAll(async () => {
    env = await setupQueueTestEnv();
    agencyId = (await createUser(env.db)).agency.id;
  });
  afterAll(async () => {
    await env?.close();
  });

  async function recipient(options: { status?: "ACTIVE" | "PREPARING" | "INACTIVE"; createdAt?: Date; deleted?: boolean } = {}): Promise<string> {
    const { id } = await createRecipient(env.db, agencyId);
    await env.db
      .update(recipients)
      .set({
        status: options.status ?? "ACTIVE",
        createdAt: options.createdAt ?? new Date("2026-11-01T00:00:00Z"),
        deletedAt: options.deleted ? new Date() : null,
      })
      .where(eq(recipients.id, id));
    return id;
  }

  async function dailyReport(recipientId: string, date: string): Promise<void> {
    await env.db.insert(reports).values({ type: "DAILY", recipientId, reportDate: date, status: "PENDING_REVIEW", isTest: false });
  }

  /** 아웃박스에 들어간 이 대상자의 일일 리포트 작업 날짜 */
  async function enqueuedDates(recipientId: string): Promise<string[]> {
    const rows = await env.db.select({ envelope: outboxMessages.envelope }).from(outboxMessages).where(eq(outboxMessages.messageType, "REPORT_GENERATE"));
    return rows
      .map((row) => row.envelope as { payload: { recipientId: string; date: string; revision: number } })
      .filter((envelope) => envelope.payload.recipientId === recipientId)
      .map((envelope) => envelope.payload.date)
      .sort();
  }

  it("보고서도 처리 기록도 없는 날짜만 빠진 것으로 본다", async () => {
    const id = await recipient();
    await dailyReport(id, "2026-11-20");
    await env.db.insert(processedMessages).values({ idempotencyKey: idempotencyKey.reportGenerateDaily(id, "2026-11-21", 1), messageType: "REPORT_GENERATE" });

    const missing = await findMissingDailyReports(env.db, ["2026-11-20", "2026-11-21", "2026-11-22"]);

    expect(missing.filter((item) => item.recipientId === id)).toEqual([{ recipientId: id, date: "2026-11-22" }]);
  });

  it("ACTIVE가 아니거나 지운 대상자, 그 날짜 뒤에 등록한 대상자는 빼고, 그날 안에 등록한 대상자는 넣는다", async () => {
    const preparing = await recipient({ status: "PREPARING" });
    const inactive = await recipient({ status: "INACTIVE" });
    const deleted = await recipient({ deleted: true });
    const lateJoin = await recipient({ createdAt: kst("2026-11-23", "00:00") });
    const sameDay = await recipient({ createdAt: kst("2026-11-22", "23:59") });

    const missing = await findMissingDailyReports(env.db, ["2026-11-22"]);
    const ids = new Set(missing.map((item) => item.recipientId));

    expect(ids.has(preparing)).toBe(false);
    expect(ids.has(inactive)).toBe(false);
    expect(ids.has(deleted)).toBe(false);
    expect(ids.has(lateJoin)).toBe(false);
    expect(ids.has(sameDay)).toBe(true);
  });

  it("배치 시각 전에는 아무것도 넣지 않고 실행 기록도 남기지 않는다", async () => {
    const outcome = await runDailyReportJob({ db: env.db, outbox: env.outbox, config: batchConfig, logger: silentLogger(), now: () => kst("2026-12-01", "09:59") });

    expect(outcome).toEqual({ status: "not_yet" });
    expect(await env.db.select().from(jobRuns).where(eq(jobRuns.runDate, "2026-12-01"))).toHaveLength(0);
  });

  it("배치 시각이 지나면 최근 7일 중 빠진 날짜를 넣고, 같은 날 다시 불러도 두 번 넣지 않는다", async () => {
    const id = await recipient();
    await dailyReport(id, "2026-12-08");

    const first = await runDailyReportJob({ db: env.db, outbox: env.outbox, config: batchConfig, logger: silentLogger(), now: () => kst("2026-12-10", "10:00") });
    const again = await runDailyReportJob({ db: env.db, outbox: env.outbox, config: batchConfig, logger: silentLogger(), now: () => kst("2026-12-10", "15:00") });

    expect(first.status).toBe("done");
    expect(again).toEqual({ status: "skipped" });
    expect(await enqueuedDates(id)).toEqual(["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-09"]);
    const [run] = await env.db.select().from(jobRuns).where(and(eq(jobRuns.jobName, "DAILY_REPORT"), eq(jobRuns.runDate, "2026-12-10")));
    expect(run!.finishedAt).toBeInstanceOf(Date);
    expect(run!.result).toMatchObject({ fromDate: "2026-12-03", toDate: "2026-12-09" });
  });

  it("넣은 작업은 판 1이고 중복 방지 키는 대상자·날짜·판으로 만든다", async () => {
    const id = await recipient();
    await runDailyReportJob({ db: env.db, outbox: env.outbox, config: batchConfig, logger: silentLogger(), now: () => kst("2026-12-11", "10:30") });

    const rows = await env.db.select({ envelope: outboxMessages.envelope, queue: outboxMessages.queue }).from(outboxMessages).where(eq(outboxMessages.messageType, "REPORT_GENERATE"));
    const mine = rows.filter((row) => (row.envelope as { payload: { recipientId: string } }).payload.recipientId === id);
    const latest = mine.find((row) => (row.envelope as { payload: { date: string } }).payload.date === "2026-12-10");

    expect(latest?.queue).toBe("REPORT");
    expect(latest?.envelope).toMatchObject({
      type: "REPORT_GENERATE",
      idempotencyKey: idempotencyKey.reportGenerateDaily(id, "2026-12-10", 1),
      payload: { reportType: "DAILY", recipientId: id, date: "2026-12-10", revision: 1 },
    });
  });

  it("워커 두 대가 동시에 돌려도 한 대만 넣는다", async () => {
    const id = await recipient();
    const other = env.another();
    const now = () => kst("2026-12-12", "10:00");

    const outcomes = await Promise.all([
      runDailyReportJob({ db: env.db, outbox: env.outbox, config: batchConfig, logger: silentLogger(), now }),
      runDailyReportJob({ db: env.db, outbox: other.outbox, config: batchConfig, logger: silentLogger(), now }),
    ]);

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["done", "skipped"]);
    const dates = await enqueuedDates(id);
    expect(dates.filter((date) => date === "2026-12-11")).toHaveLength(1);
    await other.close();
  });

  it("스케줄러는 켜질 때 바로 한 번 돈다 (배치 시각에 꺼져 있던 경우의 보충)", async () => {
    const id = await recipient();
    const now = () => kst("2026-12-13", "11:00");
    const scheduler = startDailyJobScheduler({
      batchTime: batchConfig.report.daily_batch_time,
      logger: silentLogger(),
      now,
      tasks: [{ name: "DAILY_REPORT", run: () => runDailyReportJob({ db: env.db, outbox: env.outbox, config: batchConfig, logger: silentLogger(), now }) }],
    });
    await scheduler.stop();

    expect(await enqueuedDates(id)).toContain("2026-12-12");
  });
});

function silentLogger() {
  const noop = () => undefined;
  const logger = { error: noop, warn: noop, info: noop, debug: noop, child: () => logger };
  return logger;
}

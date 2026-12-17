import { and, eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { migrateUp } from "../db/migrate.js";
import { jobRuns } from "../db/schema/index.js";
import { createLogger } from "../logger.js";
import { testDb, type TestDb } from "../queue/test-fixtures.js";
import { runDailyJob } from "./job-runs.js";

// 이슈 #153 할 일 4·5: 정기 작업은 작업 이름과 날짜로 실행 기록을 남겨 두 번 실행하지 않고, 처리 결과를 DB와 로그에 남깁니다(명세 02 F-OPS-04 4·5번, 7장 4-8).

describe.skipIf(!TEST_DB_URL)("정기 작업 실행 기록 job_runs (#153)", () => {
  let tmp: TempDatabase;
  let db: TestDb;
  const logLines: string[] = [];
  const logger = createLogger({ service: "test", write: (line) => logLines.push(line) });
  const extraPools: pg.Pool[] = [];

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool);
    db = testDb(tmp.pool);
  });
  afterAll(async () => {
    await Promise.all(extraPools.map((pool) => pool.end().catch(() => undefined)));
    await tmp?.drop();
  });

  /** 같은 임시 DB에 별도 연결로 붙는 다른 워커 */
  function anotherWorkerDb(): TestDb {
    const pool = new pg.Pool({ connectionString: tmp.pool.options.connectionString });
    // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
    pool.on("error", () => {});
    extraPools.push(pool);
    return testDb(pool);
  }

  async function rowOf(jobName: string, runDate: string) {
    const rows = await db.select().from(jobRuns).where(and(eq(jobRuns.jobName, jobName), eq(jobRuns.runDate, runDate)));
    return rows;
  }

  it("처음 부르면 실행하고 끝난 시각과 결과를 남긴다", async () => {
    const outcome = await runDailyJob({ db, logger, jobName: "TEST_FIRST", runDate: "2026-12-10", run: async () => ({ enqueued: 3 }) });

    expect(outcome).toEqual({ status: "done", result: { enqueued: 3 } });
    const rows = await rowOf("TEST_FIRST", "2026-12-10");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.startedAt).toBeInstanceOf(Date);
    expect(rows[0]!.finishedAt).toBeInstanceOf(Date);
    expect(rows[0]!.result).toEqual({ enqueued: 3 });
  });

  it("같은 작업·같은 날짜를 다시 부르면 실행하지 않고 건너뛴다", async () => {
    let calls = 0;
    const run = async () => {
      calls += 1;
      return { enqueued: 1 };
    };
    await runDailyJob({ db, logger, jobName: "TEST_TWICE", runDate: "2026-12-10", run });
    const second = await runDailyJob({ db, logger, jobName: "TEST_TWICE", runDate: "2026-12-10", run });

    expect(second).toEqual({ status: "skipped" });
    expect(calls).toBe(1);
    expect(await rowOf("TEST_TWICE", "2026-12-10")).toHaveLength(1);
  });

  it("워커 두 대가 동시에 불러도 한 대만 실행한다", async () => {
    let calls = 0;
    const run = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { enqueued: 1 };
    };
    const outcomes = await Promise.all([
      runDailyJob({ db, logger, jobName: "TEST_RACE", runDate: "2026-12-10", run }),
      runDailyJob({ db: anotherWorkerDb(), logger, jobName: "TEST_RACE", runDate: "2026-12-10", run }),
    ]);

    expect(calls).toBe(1);
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(["done", "skipped"]);
    expect(await rowOf("TEST_RACE", "2026-12-10")).toHaveLength(1);
  });

  it("날짜나 작업 이름이 다르면 따로 실행한다", async () => {
    const run = async () => ({ ok: true });
    const outcomes = await Promise.all([
      runDailyJob({ db, logger, jobName: "TEST_SPLIT_A", runDate: "2026-12-09", run }),
      runDailyJob({ db, logger, jobName: "TEST_SPLIT_A", runDate: "2026-12-10", run }),
      runDailyJob({ db, logger, jobName: "TEST_SPLIT_B", runDate: "2026-12-10", run }),
    ]);

    expect(outcomes.every((outcome) => outcome.status === "done")).toBe(true);
  });

  it("실행 중 실패하면 선점을 풀어 다음 호출이 다시 실행한다", async () => {
    const failed = await runDailyJob({
      db,
      logger,
      jobName: "TEST_FAIL",
      runDate: "2026-12-10",
      run: async () => {
        throw new Error("일부러 실패");
      },
    });

    expect(failed).toEqual({ status: "failed" });
    expect(await rowOf("TEST_FAIL", "2026-12-10")).toHaveLength(0);

    const retried = await runDailyJob({ db, logger, jobName: "TEST_FAIL", runDate: "2026-12-10", run: async () => ({ enqueued: 2 }) });
    expect(retried).toEqual({ status: "done", result: { enqueued: 2 } });
  });

  it("실패 로그에는 작업 이름·날짜·오류 종류만 남고 오류 메시지 원문은 남지 않는다", async () => {
    logLines.length = 0;
    await runDailyJob({
      db,
      logger,
      jobName: "TEST_FAIL_LOG",
      runDate: "2026-12-10",
      run: async () => {
        throw new Error("홍길동 010-1234-5678");
      },
    });

    const joined = logLines.join("\n");
    expect(joined).toContain("TEST_FAIL_LOG");
    expect(joined).toContain("2026-12-10");
    expect(joined).not.toContain("홍길동");
    expect(joined).not.toContain("010-1234-5678");
  });

  it("끝나면 작업 이름·날짜·결과를 로그에 남긴다", async () => {
    logLines.length = 0;
    await runDailyJob({ db, logger, jobName: "TEST_LOG", runDate: "2026-12-10", run: async () => ({ enqueued: 5 }) });

    const done = logLines.map((line) => JSON.parse(line) as Record<string, unknown>).find((line) => line.job === "TEST_LOG");
    expect(done).toMatchObject({ level: "info", job: "TEST_LOG", runDate: "2026-12-10", result: { enqueued: 5 } });
  });

  it("날짜 형식이 YYYY-MM-DD가 아니면 기록하지 않고 던진다", async () => {
    await expect(runDailyJob({ db, logger, jobName: "TEST_BAD_DATE", runDate: "2026-13-40", run: async () => ({}) })).rejects.toThrow();
    await expect(runDailyJob({ db, logger, jobName: "TEST_BAD_DATE", runDate: "20261210", run: async () => ({}) })).rejects.toThrow();
  });
});

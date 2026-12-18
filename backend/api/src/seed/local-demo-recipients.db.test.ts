import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { count, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";
import { createDeviceEventService, type DeviceEventsDeps } from "../devices/device-events.service.js";
import { createDeviceTokenVerifier } from "../devices/device-token.js";
import { currentFallConfigResolver } from "../devices/fall-verification.js";
import { SEED_IDS, SEED_LOCAL_DEMO } from "./ids.js";
import { activityBaselineDates } from "./local-activity-baseline.js";

// 이슈 #469: 로컬 시드(`pnpm db:seed`의 진입점)를 실제 PostgreSQL에서 돌려 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const API_DIR = fileURLToPath(new URL("../..", import.meta.url));
const config = loadConfig();
const { activityBatches, devices, guardians, recipientAssignments, recipients } = schema;

describe.skipIf(!TEST_DB_URL)("로컬 시연용 가상 대상자 (#469)", () => {
  let dbName: string;
  let dbUrl: string;
  let pool: pg.Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  const key = randomBytes(32);
  const password = () => `pw-${randomBytes(9).toString("hex")}`;
  const env = {
    SEED_ADMIN_EMAIL: `seed-admin-${randomBytes(4).toString("hex")}@example.test`,
    SEED_ADMIN_PASSWORD: password(),
    SEED_CARE_WORKER_PASSWORD: password(),
    SEED_SOCIAL_WORKER_PASSWORD: password(),
    SEED_GUARDIAN_PASSWORD: password(),
    FIELD_ENCRYPTION_LOCAL_KEY: key.toString("base64"),
  };
  const demoIds = SEED_LOCAL_DEMO.map((d) => d.recipientId);

  const seed = () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/db/seed.ts"], {
      cwd: API_DIR,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "test", DB_URL: dbUrl, ...env },
    });
    expect(result.status, result.stderr).toBe(0);
  };

  const rowCounts = async () => {
    const out: number[] = [];
    for (const table of [recipients, recipientAssignments, devices]) {
      const [row] = await db.select({ n: count() }).from(table);
      out.push(row!.n);
    }
    return out;
  };

  beforeAll(async () => {
    dbName = `ai_care_test_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const url = new URL(TEST_DB_URL as string);
    url.pathname = `/${dbName}`;
    dbUrl = url.toString();
    pool = new pg.Pool({ connectionString: dbUrl });
    // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    seed();
  });

  afterAll(async () => {
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  it("두 번 실행해도 대상자·배정·기기 행 수가 같다", async () => {
    expect(await rowCounts()).toEqual([6, 12, 8]);
    seed();
    expect(await rowCounts()).toEqual([6, 12, 8]);
  });

  it("평소 대비 확인용 활동 요약(#189): 어제까지 8일 × 10시간 묶음이 가상대상자01 안방 카메라에 있고, 다시 실행해도 늘지 않으며, 어제 누움만 평소의 2.5배다", async () => {
    const lyingByDate = async () => {
      const rows = await db.select().from(activityBatches).where(inArray(activityBatches.recipientId, [SEED_IDS.recipient]));
      const byDate = new Map<string, number>();
      for (const row of rows) {
        expect(row.deviceId).toBe(SEED_IDS.devices.bedroom);
        const date = new Date(row.hourStart.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
        const lyingSec = (row.buckets as Array<{ lyingSec: number }>).reduce((sum, bucket) => sum + bucket.lyingSec, 0);
        byDate.set(date, (byDate.get(date) ?? 0) + lyingSec / 60);
      }
      return { count: rows.length, byDate };
    };
    const first = await lyingByDate();
    expect(first.count).toBe(80);
    seed();
    const again = await lyingByDate();
    expect(again.count).toBe(80);
    const dates = activityBaselineDates(new Date());
    expect([...again.byDate.keys()].sort()).toEqual(dates);
    expect(dates.map((date) => again.byDate.get(date))).toEqual([100, 100, 100, 100, 100, 100, 100, 250]);
  });

  it("새 대상자마다 1차 TEST-S01·2차 TEST-W01 배정이 있고, 보호자 연결이 없고 보호자 알림이 꺼져 있다", async () => {
    const assigned = await db.select().from(recipientAssignments).where(inArray(recipientAssignments.recipientId, demoIds));
    expect(assigned.map((a) => [a.recipientId, a.alertPriority, a.userId]).sort()).toEqual(
      demoIds.flatMap((id) => [
        [id, 1, SEED_IDS.users.careWorker],
        [id, 2, SEED_IDS.users.socialWorker],
      ]),
    );
    expect(await db.select().from(guardians).where(inArray(guardians.recipientId, demoIds))).toEqual([]);
    const rows = await db.select().from(recipients).where(inArray(recipients.id, demoIds));
    expect(rows.map((r) => [r.recipientCode, r.name]).sort()).toEqual(SEED_LOCAL_DEMO.map((d) => [d.recipientCode, d.name]));
    expect(rows.every((r) => r.status === "ACTIVE" && !r.isGuardianAlertEnabled)).toBe(true);
    const cipher = createFieldCipher({ kind: "local", service: "api", key });
    for (const row of rows) {
      expect(await cipher.decrypt("phone", row.phoneEnc!)).toMatch(/^010-0000-\d{4}$/);
      expect(await cipher.decrypt("address", row.addressDetailEnc)).toContain("가상 주소");
    }
  });

  it("모의 낙상 API가 대상 기기 6대를 돌려주고, TEST-S02의 모의 낙상 뒤에도 TEST-S03에는 만들 수 있다", async () => {
    const logger = createLogger({ service: "test", write: () => undefined });
    const secret = randomBytes(24).toString("hex");
    const deviceEvents: DeviceEventsDeps = {
      db,
      outbox: createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger }),
      config,
      resolveFallConfig: currentFallConfigResolver(config),
      verifyDeviceToken: createDeviceTokenVerifier(secret),
      sendOpsAlert: async () => ({ status: "SENT", attempts: 1 }),
      logger,
    };
    const app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      mockFalls: { db, jwtSecret: secret, enabled: true, deviceEvents: createDeviceEventService(deviceEvents), logger },
      deviceEvents,
    });
    try {
      const { token } = issueAccessToken({ userId: SEED_IDS.users.admin, role: "ADMIN" }, { secret, ttlMin: config.auth.access_token_ttl_min });
      const headers = { authorization: `Bearer ${token}` };
      const list = await app.inject({ method: "GET", url: "/api/v1/mock-fall-targets", headers });
      expect(list.statusCode).toBe(200);
      const { data } = list.json() as { data: { devices: { deviceId: string; recipientCode: string }[] } };
      expect(data.devices.map((d) => d.recipientCode)).toEqual([1, 2, 3, 4, 5, 6].map((n) => `TEST-S0${n}`));

      const fall = (index: number) =>
        app.inject({ method: "POST", url: "/api/v1/mock-falls", headers, payload: { deviceId: data.devices[index]!.deviceId, scenario: "LYING" } });
      expect((await fall(1)).statusCode).toBe(201);
      expect((await fall(1)).statusCode).toBe(409);
      expect((await fall(2)).statusCode).toBe(201);
    } finally {
      await app.close();
    }
  });
});

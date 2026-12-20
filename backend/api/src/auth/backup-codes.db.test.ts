import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BACKUP_CODE_COUNT,
  createLogger,
  createMemoryDedupe,
  createOpsAlerter,
  FakeOpsAlertTransport,
  hashBackupCode,
  loadConfig,
  type OpsAlertInput,
  type SendOpsAlert,
} from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { issueBackupCodes, verifyBackupCode, type VerifyBackupCodeDeps } from "./backup-codes.service.js";
import { runIssueBackupCodes } from "./issue-backup-codes.js";

// 이슈 #172(F-AUTH-12) 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 관리자 인증번호(#164)의 경로가 아직 없어, 인증번호 요청(`login_challenges`) 행을 직접 넣고 확인 함수를 부릅니다.
// 틀릴 수 있는 횟수는 설정 파일(`auth.admin_code_max_attempts`)에서 읽습니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const MAX = config.auth.admin_code_max_attempts;
const { adminBackupCodes, auditLogs, loginChallenges, users } = schema;

type Db = ReturnType<typeof drizzle<typeof schema>>;

describe.skipIf(!TEST_DB_URL)("관리자 백업 코드 (#172)", () => {
  let dbName: string;
  let dbUrl: string;
  let pool: pg.Pool;
  let db: Db;
  const logLines: string[] = [];
  const logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
  const transport = new FakeOpsAlertTransport(logger);
  const alertInputs: OpsAlertInput[] = [];
  let deps: VerifyBackupCodeDeps;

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
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    const realAlert = createOpsAlerter({
      transport,
      dedupe: createMemoryDedupe(),
      logger,
      policy: { attempts: 1, delaysSec: [], timeoutSec: 1 },
    });
    const sendOpsAlert: SendOpsAlert = async (input) => {
      alertInputs.push(input);
      return realAlert(input);
    };
    deps = { db, config, sendOpsAlert, logger };
  });

  afterAll(async () => {
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  async function newUser(role: "ADMIN" | "CARE_WORKER" = "ADMIN", status: "ACTIVE" | "SUSPENDED" = "ACTIVE"): Promise<string> {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `backup-${randomBytes(5).toString("hex")}@example.test`,
        passwordHash: "x",
        name: "가상관리자",
        phoneEnc: "x",
        role,
        status,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning({ id: users.id });
    return row!.id;
  }

  /** #164가 비밀번호 확인 뒤 만들 인증번호 요청 행을 직접 넣습니다. */
  async function newChallenge(userId: string, options: { expiresInSec?: number; attemptCount?: number } = {}): Promise<string> {
    const now = Date.now();
    const [row] = await db
      .insert(loginChallenges)
      .values({
        userId,
        codeHash: randomBytes(32).toString("hex"),
        expiresAt: new Date(now + (options.expiresInSec ?? 300) * 1000),
        attemptCount: options.attemptCount ?? 0,
        sentAt: new Date(now),
      })
      .returning({ id: loginChallenges.id });
    return row!.id;
  }

  const verify = (challengeId: string, backupCode: string) => verifyBackupCode(deps, { challengeId, backupCode, traceId: randomUUID() });

  /** 알림은 기다리지 않고 보내므로, 확인 전에 한 번 양보합니다. */
  const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("발급 명령을 돌리면 코드 10개가 출력에 한 번 보이고, DB에는 해시만 있다", async () => {
    const userId = await newUser();
    const outputs: string[] = [];
    const before = logLines.length;
    const code = await runIssueBackupCodes({
      args: [userId],
      env: { DB_URL: dbUrl },
      logger,
      openDb: (url) => {
        const p = new pg.Pool({ connectionString: url });
        return { db: drizzle(p, { schema }), close: () => p.end() };
      },
      write: (text) => void outputs.push(text),
    });
    expect(code).toBe(0);
    expect(outputs).toHaveLength(1);
    const shown = outputs[0]!.match(/[2-9A-HJKMNP-TV-Z]{4}(-[2-9A-HJKMNP-TV-Z]{4}){3}/g) ?? [];
    expect(shown).toHaveLength(BACKUP_CODE_COUNT);
    expect(new Set(shown).size).toBe(BACKUP_CODE_COUNT);

    const rows = await db.select().from(adminBackupCodes).where(eq(adminBackupCodes.userId, userId));
    expect(rows).toHaveLength(BACKUP_CODE_COUNT);
    expect(rows.every((r) => r.batchNo === 1 && r.usedAt === null && r.revokedAt === null)).toBe(true);
    expect(rows.map((r) => r.codeHash).sort()).toEqual(shown.map((c) => hashBackupCode(userId, c)).sort());
    const stored = JSON.stringify(rows);
    const newLogs = logLines.slice(before).join("\n");
    for (const c of shown) {
      expect(stored).not.toContain(c.replace(/-/g, ""));
      expect(stored).not.toContain(c);
      expect(newLogs).not.toContain(c);
    }

    const [audit] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "BACKUP_CODE_ISSUED"), eq(auditLogs.targetId, userId)));
    expect(audit).toMatchObject({ actorType: "SYSTEM", result: "SUCCESS", detail: { securityEvent: true, batchNo: 1, issuedCount: 10, revokedCount: 0 } });
  });

  it("발급 명령은 인자가 틀리거나 활성 관리자가 아니면 발급하지 않고 종료 코드 1이다", async () => {
    const run = (args: string[]) =>
      runIssueBackupCodes({
        args,
        env: { DB_URL: dbUrl },
        logger,
        openDb: (url) => {
          const p = new pg.Pool({ connectionString: url });
          return { db: drizzle(p, { schema }), close: () => p.end() };
        },
        write: () => {
          throw new Error("출력하면 안 됨");
        },
      });
    expect(await run([])).toBe(1);
    expect(await run(["admin@example.test"])).toBe(1);
    const worker = await newUser("CARE_WORKER");
    const suspended = await newUser("ADMIN", "SUSPENDED");
    expect(await run([worker])).toBe(1);
    expect(await run([suspended])).toBe(1);
    expect(await run([randomUUID()])).toBe(1);
    const rows = await db.select().from(adminBackupCodes).where(eq(adminBackupCodes.userId, worker));
    expect(rows).toHaveLength(0);
  });

  it("백업 코드가 맞으면 그 계정과 남은 개수를 돌려주고, 같은 코드는 다시 쓸 수 없다", async () => {
    const userId = await newUser();
    const issued = await issueBackupCodes({ db }, userId);
    if (issued.status !== "ISSUED") throw new Error("발급 실패");
    const code = issued.codes[0]!;

    const first = await verify(await newChallenge(userId), code.toLowerCase());
    expect(first).toEqual({ status: "OK", userId, remainingCodes: BACKUP_CODE_COUNT - 1 });

    const again = await verify(await newChallenge(userId), code);
    expect(again).toMatchObject({ status: "INVALID", errorCode: "AUTH_CODE_INVALID", remainingAttempts: MAX - 1 });

    const second = await verify(await newChallenge(userId), issued.codes[1]!);
    expect(second).toEqual({ status: "OK", userId, remainingCodes: BACKUP_CODE_COUNT - 2 });
  });

  it("맞은 인증번호 요청은 다 쓴 것으로 표시되어 같은 요청으로 다시 들어올 수 없다", async () => {
    const userId = await newUser();
    const issued = await issueBackupCodes({ db }, userId);
    if (issued.status !== "ISSUED") throw new Error("발급 실패");
    const challengeId = await newChallenge(userId);
    expect((await verify(challengeId, issued.codes[0]!)).status).toBe("OK");
    expect(await verify(challengeId, issued.codes[1]!)).toEqual({ status: "EXPIRED", errorCode: "AUTH_CODE_EXPIRED" });
    const [row] = await db.select().from(loginChallenges).where(eq(loginChallenges.id, challengeId));
    expect(row!.consumedAt).not.toBeNull();
  });

  it("백업 코드 로그인은 감사 로그(보안 이벤트)와 운영 알림에 계정 번호만 남긴다", async () => {
    const userId = await newUser();
    const issued = await issueBackupCodes({ db }, userId);
    if (issued.status !== "ISSUED") throw new Error("발급 실패");
    const code = issued.codes[3]!;
    const challengeId = await newChallenge(userId);
    const sentBefore = transport.sent.length;
    const logBefore = logLines.length;

    expect((await verify(challengeId, code)).status).toBe("OK");
    await flush();

    const [audit] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "BACKUP_CODE_USED"), eq(auditLogs.targetId, userId)));
    expect(audit).toMatchObject({
      actorType: "USER",
      actorId: userId,
      result: "SUCCESS",
      detail: { securityEvent: true, challengeId, batchNo: 1, remainingCodes: BACKUP_CODE_COUNT - 1 },
    });

    const input = alertInputs.at(-1)!;
    expect(input).toMatchObject({ kind: "BACKUP_CODE_LOGIN", subjectId: userId, reason: "BACKUP_CODE_USED" });
    const message = transport.sent.slice(sentBefore).join("\n");
    expect(transport.sent.length).toBe(sentBefore + 1);
    expect(message).toContain(userId);
    const everything = [JSON.stringify(audit), JSON.stringify(input), message, logLines.slice(logBefore).join("\n")].join("\n");
    expect(everything).not.toContain(code);
    expect(everything).not.toContain(code.replace(/-/g, ""));
    expect(everything).not.toContain("example.test");
    expect(everything).not.toContain("가상관리자");
  });

  it("다시 발급하면 이전 코드는 폐기되어 로그인할 수 없고, 새 코드로는 된다", async () => {
    const userId = await newUser();
    const first = await issueBackupCodes({ db }, userId);
    if (first.status !== "ISSUED") throw new Error("발급 실패");
    expect((await verify(await newChallenge(userId), first.codes[0]!)).status).toBe("OK");

    const second = await issueBackupCodes({ db }, userId);
    if (second.status !== "ISSUED") throw new Error("발급 실패");
    expect(second).toMatchObject({ batchNo: 2, revokedCount: BACKUP_CODE_COUNT - 1 });
    expect(second.codes.some((c) => first.codes.includes(c))).toBe(false);

    const old = await verify(await newChallenge(userId), first.codes[1]!);
    expect(old).toMatchObject({ status: "INVALID", errorCode: "AUTH_CODE_INVALID" });
    const fresh = await verify(await newChallenge(userId), second.codes[0]!);
    expect(fresh).toEqual({ status: "OK", userId, remainingCodes: BACKUP_CODE_COUNT - 1 });

    const active = await db
      .select()
      .from(adminBackupCodes)
      .where(and(eq(adminBackupCodes.userId, userId), isNull(adminBackupCodes.usedAt), isNull(adminBackupCodes.revokedAt)));
    expect(active.every((r) => r.batchNo === 2)).toBe(true);
    const issuedAudits = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "BACKUP_CODE_ISSUED"), eq(auditLogs.targetId, userId)));
    expect(issuedAudits.map((a) => (a.detail as { batchNo: number }).batchNo).sort()).toEqual([1, 2]);
  });

  it(`틀리면 남은 횟수를 알려 주고, ${MAX}번 틀리면 맞는 코드로도 더 시도할 수 없다`, async () => {
    const userId = await newUser();
    const issued = await issueBackupCodes({ db }, userId);
    if (issued.status !== "ISSUED") throw new Error("발급 실패");
    const challengeId = await newChallenge(userId);

    for (let i = 1; i <= MAX; i += 1) {
      const wrong = await verify(challengeId, i % 2 === 0 ? "모양이 틀린 값" : "2222-2222-2222-2222");
      expect(wrong).toMatchObject({ status: "INVALID", errorCode: "AUTH_CODE_INVALID", remainingAttempts: MAX - i });
    }
    expect(await verify(challengeId, issued.codes[0]!)).toEqual({ status: "EXPIRED", errorCode: "AUTH_CODE_EXPIRED" });
    const rows = await db.select().from(adminBackupCodes).where(and(eq(adminBackupCodes.userId, userId), isNull(adminBackupCodes.usedAt)));
    expect(rows).toHaveLength(BACKUP_CODE_COUNT);
  });

  it("메일 인증번호에서 이미 틀린 횟수도 함께 센다", async () => {
    const userId = await newUser();
    const issued = await issueBackupCodes({ db }, userId);
    if (issued.status !== "ISSUED") throw new Error("발급 실패");
    const challengeId = await newChallenge(userId, { attemptCount: MAX - 1 });
    expect(await verify(challengeId, "2222-2222-2222-2222")).toMatchObject({ status: "INVALID", remainingAttempts: 0 });
    expect((await verify(challengeId, issued.codes[0]!)).status).toBe("EXPIRED");
  });

  it("만료된 요청, 없는 요청, 활성 관리자가 아닌 계정의 요청은 코드를 쓰지 않고 AUTH_CODE_EXPIRED다", async () => {
    const userId = await newUser();
    const issued = await issueBackupCodes({ db }, userId);
    if (issued.status !== "ISSUED") throw new Error("발급 실패");
    const code = issued.codes[0]!;

    expect(await verify(await newChallenge(userId, { expiresInSec: -1 }), code)).toEqual({ status: "EXPIRED", errorCode: "AUTH_CODE_EXPIRED" });
    expect(await verify(randomUUID(), code)).toEqual({ status: "EXPIRED", errorCode: "AUTH_CODE_EXPIRED" });

    const challengeId = await newChallenge(userId);
    await db.update(users).set({ status: "SUSPENDED" }).where(eq(users.id, userId));
    expect(await verify(challengeId, code)).toEqual({ status: "EXPIRED", errorCode: "AUTH_CODE_EXPIRED" });

    const [row] = await db.select().from(adminBackupCodes).where(eq(adminBackupCodes.codeHash, hashBackupCode(userId, code)!));
    expect(row!.usedAt).toBeNull();
  });

  it("같은 코드를 동시에 두 요청으로 넣어도 한 번만 맞는다", async () => {
    const userId = await newUser();
    const issued = await issueBackupCodes({ db }, userId);
    if (issued.status !== "ISSUED") throw new Error("발급 실패");
    const code = issued.codes[0]!;
    const [a, b] = await Promise.all([verify(await newChallenge(userId), code), verify(await newChallenge(userId), code)]);
    expect([a.status, b.status].sort()).toEqual(["INVALID", "OK"]);
  });

  it("다른 계정의 코드로는 로그인할 수 없다", async () => {
    const owner = await newUser();
    const other = await newUser();
    const issued = await issueBackupCodes({ db }, owner);
    if (issued.status !== "ISSUED") throw new Error("발급 실패");
    expect((await verify(await newChallenge(other), issued.codes[0]!)).status).toBe("INVALID");
  });
});

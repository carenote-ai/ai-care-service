import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { count, eq, inArray } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DailyReportContent, IncidentReportContent, LoginResponse, Me } from "@ai-care/contracts";
import { createFieldCipher, createLogger, loadConfig, type FieldCipher, type Logger } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildApp } from "../app.js";
import { createDeviceTokenVerifier, signDeviceToken } from "../devices/device-token.js";
import { authenticateRecipientDevice, signRecipientDeviceToken } from "../recipient-devices/index.js";
import { runSeed, type SeedAccounts } from "./seed.js";
import { SEED_DEVICE_TOKEN_IDS, SEED_IDS, SEED_LOGIN_IDS, SEED_RECIPIENT_CODE, SEED_RECIPIENT_PHONE_TOKEN_IDS } from "./ids.js";

// 이슈 #89 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 임시 데이터베이스를 만들고 끝나면 지웁니다. 비밀번호·이메일·키는 이 시험이 매번 만든 무작위 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const WEB_ORIGIN = "https://app.example.test";
const API_DIR = fileURLToPath(new URL("../..", import.meta.url));
const REPO_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const randomPassword = () => `pw-${randomBytes(9).toString("hex")}`;

const { agencies, devices, guardians, incidentActions, incidentDevices, incidents, recipientAssignments, recipients, refreshTokens, reports, users, visitLogs } = schema;

describe.skipIf(!TEST_DB_URL)("테스트 계정과 시드 데이터 (#89)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let app: FastifyInstance;
  let cipher: FieldCipher;
  let key: Buffer;
  let dbUrl: string;
  let accounts: SeedAccounts;
  const logLines: string[] = [];
  const logger: Logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });

  const newAccounts = (): SeedAccounts => ({
    adminEmail: `seed-admin-${randomBytes(4).toString("hex")}@example.test`,
    adminPassword: randomPassword(),
    careWorkerPassword: randomPassword(),
    socialWorkerPassword: randomPassword(),
    guardianPassword: randomPassword(),
  });
  const seed = (acc: SeedAccounts = accounts) => runSeed({ db, cipher, logger }, acc);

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
    key = randomBytes(32);
    cipher = createFieldCipher({ kind: "local", service: "api", key });
    accounts = newAccounts();
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      auth: { db, config, jwtSecret: SECRET, webOrigins: [WEB_ORIGIN], secureCookie: true, logger },
    });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  const rowCounts = async () => {
    const tables = [agencies, users, recipients, recipientAssignments, guardians, devices, visitLogs, incidents, incidentActions, incidentDevices, reports] as const;
    const out: number[] = [];
    for (const table of tables) {
      const [row] = await db.select({ n: count() }).from(table);
      out.push(row!.n);
    }
    return out;
  };

  // ── 완료 조건 1: 시드 한 번으로 5종 ───────────────────────────────────────
  it("시드 한 번으로 계정 4종과 로그인 없는 가상 대상자, 기관, 기기 3대(카메라 2대와 시뮬레이터), 1·2차 배정, 보호자 연결이 만들어진다", async () => {
    // 기관은 마이그레이션 `202612101500_default_agency`(#173)가 시드와 같은 ID·값으로 먼저 넣었습니다.
    // 시드는 그 행을 건너뛰고(트랜잭션 전체가 실패하지 않고) 나머지를 넣어, 기관은 1건 그대로이고 시드 계정·대상자가 그 기관에 붙습니다.
    const [migrated] = await db.select().from(agencies);
    expect(migrated).toMatchObject({ id: SEED_IDS.agency, sido: "서울특별시", sigungu: "○○구", name: "시범 기관", reportEmail: "agency@example.test", phone: "02-000-0000" });
    const result = await seed();
    expect(result.passwordReset).toEqual([]);
    expect(result.inserted.agencies).toBe(0);
    expect(result.inserted.users).toBe(4);
    expect(await db.select().from(agencies)).toEqual([migrated]);

    const accountRows = await db.select().from(users);
    expect(accountRows.map((u) => [u.loginId, u.role, u.status]).sort()).toEqual(
      [
        [SEED_LOGIN_IDS.admin, "ADMIN", "ACTIVE"],
        [SEED_LOGIN_IDS.careWorker, "CARE_WORKER", "ACTIVE"],
        [SEED_LOGIN_IDS.socialWorker, "SOCIAL_WORKER", "ACTIVE"],
        [SEED_LOGIN_IDS.guardian, "GUARDIAN", "ACTIVE"],
      ].sort(),
    );
    // 돌봄 대상자는 로그인이 없어 users 표에 두지 않습니다(7장 4-1).
    expect(accountRows.some((u) => u.role === "RECIPIENT")).toBe(false);
    const byLogin = new Map(accountRows.map((u) => [u.loginId, u]));
    expect(byLogin.get(SEED_LOGIN_IDS.careWorker)!.agencyId).toBe(SEED_IDS.agency);
    expect(byLogin.get(SEED_LOGIN_IDS.socialWorker)!.agencyId).toBe(SEED_IDS.agency);
    expect(byLogin.get(SEED_LOGIN_IDS.guardian)!.agencyId).toBeNull();
    expect(byLogin.get(SEED_LOGIN_IDS.admin)!.agencyId).toBeNull();
    expect(byLogin.get(SEED_LOGIN_IDS.admin)!.emailEnc).not.toBeNull();
    expect(accountRows.every((u) => u.mustChangePassword === false)).toBe(true);

    expect(await db.select().from(agencies)).toHaveLength(1);
    const [recipient] = await db.select().from(recipients);
    expect(recipient).toMatchObject({ id: SEED_IDS.recipient, recipientCode: SEED_RECIPIENT_CODE, status: "ACTIVE", agencyId: SEED_IDS.agency });

    const deviceRows = await db.select().from(devices).where(eq(devices.recipientId, SEED_IDS.recipient));
    expect(deviceRows.map((d) => [d.location, d.status, d.isDemoModeAllowed]).sort()).toEqual([
      ["BEDROOM", "ACTIVE", false],
      ["LIVING_ROOM", "ACTIVE", false],
      // 시뮬레이터 전용 기기(#92): "데모 모드 허용"이 켜져 있어 서버가 이 기기의 사건을 테스트로 표시합니다.
      ["OTHER", "ACTIVE", true],
    ]);

    const assigned = await db.select().from(recipientAssignments).where(eq(recipientAssignments.recipientId, SEED_IDS.recipient));
    expect(assigned.map((a) => [a.alertPriority, a.userId]).sort()).toEqual(
      [
        [1, SEED_IDS.users.careWorker],
        [2, SEED_IDS.users.socialWorker],
      ].sort(),
    );
    const links = await db.select().from(guardians);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ recipientId: SEED_IDS.recipient, userId: SEED_IDS.users.guardian, unlinkedAt: null });
  });

  it("안부확인 기록, 이미 끝난 사건, 보고서 예시가 들어가고 진행 중인 사건은 없다", async () => {
    const logs = await db.select().from(visitLogs);
    expect(logs.map((l) => [l.serviceType, l.status, l.visitDate]).sort()).toEqual([
      ["PHONE", "CONFIRMED", "2026-12-02"],
      ["VISIT", "CONFIRMED", "2026-12-01"],
    ]);
    const closed = await db.select().from(incidents);
    expect(closed.map((i) => [i.displayNo, i.status, i.closeMethod]).sort()).toEqual([
      ["FALL-20261203-0001", "RESOLVED", "VISIT"],
      ["FALL-20261205-0001", "DISMISSED", "SCREEN_ONLY"],
    ]);
    // 끝난 사건은 다음 동작이 없습니다(주기 점검이 집지 않게).
    expect(closed.every((i) => i.timerPhase === null && i.timerDueAt === null && i.closedAt !== null && i.isTest)).toBe(true);
    expect(await db.select().from(incidentActions)).toHaveLength(2);

    const reportRows = await db.select().from(reports);
    expect(reportRows.map((r) => [r.type, r.status]).sort()).toEqual([
      ["DAILY", "PENDING_REVIEW"],
      ["INCIDENT", "PENDING_REVIEW"],
    ]);
    const daily = reportRows.find((r) => r.type === "DAILY")!;
    const incident = reportRows.find((r) => r.type === "INCIDENT")!;
    expect(DailyReportContent.safeParse(daily.content).success).toBe(true);
    expect(IncidentReportContent.safeParse(incident.content).success).toBe(true);
    expect(incident.incidentId).toBe(SEED_IDS.incidents.resolved);

    // 검토 화면(SW-031)·전달본 미리 보기(SW-034)가 값을 그대로 보이므로 영문 코드가 없어야 합니다(#1034).
    const content = IncidentReportContent.parse(incident.content);
    const text = JSON.stringify({ ...content, accident: { ...content.accident, occurredAt: "", foundAt: "", timeline: [], actions: [] } });
    expect(text).not.toMatch(/FALL|REAL_FALL|RESOLVED|VISIT|ON_SITE|BASIC|INTENSIVE/);
    expect(content.accident.accidentTypes).toEqual(["위기 예방(대응) 사례", "기타(낙상 의심)"]);
    expect(content.result).toMatchObject({ outcome: "실제 낙상", closedBy: "가상지원사A (방문)" });
    // 요약·사고 장소가 사건을 감지한 카메라(안방)와 같습니다.
    const [camera] = await db
      .select({ label: devices.label })
      .from(incidentDevices)
      .innerJoin(devices, eq(devices.id, incidentDevices.deviceId))
      .where(eq(incidentDevices.incidentId, SEED_IDS.incidents.resolved));
    expect(camera!.label).toBe("안방");
    expect(content.accident.place).toBe(camera!.label);
    expect(content.summary).toMatchObject({ where: camera!.label });
  });

  it("지난 사건 둘에 감지한 카메라가 하나씩 붙고 사건 시각·사건 이벤트와 맞는다 (#280)", async () => {
    const rows = await db
      .select({
        displayNo: incidents.displayNo,
        label: devices.label,
        location: devices.location,
        eventId: incidentDevices.eventId,
        sourceEventId: incidents.sourceEventId,
        eventType: incidentDevices.eventType,
        cameraDetectedAt: incidentDevices.detectedAt,
        incidentDetectedAt: incidents.detectedAt,
      })
      .from(incidentDevices)
      .innerJoin(incidents, eq(incidents.id, incidentDevices.incidentId))
      .innerJoin(devices, eq(devices.id, incidentDevices.deviceId));
    expect(rows.map((r) => [r.displayNo, r.label, r.location]).sort()).toEqual([
      ["FALL-20261203-0001", "안방", "BEDROOM"],
      ["FALL-20261205-0001", "거실", "LIVING_ROOM"],
    ]);
    for (const row of rows) {
      // 사건을 만든 이벤트와 같은 이벤트이고, 같은 기기·같은 이벤트로 다시 들어오는 보고를 병합으로 잘못 보지 않게 사건과 시각도 같습니다.
      expect(row.eventId).toBe(row.sourceEventId);
      expect(row.eventType).toBe("FALL_DETECTED");
      expect(row.cameraDetectedAt.getTime()).toBe(row.incidentDetectedAt.getTime());
    }
  });

  it("끝난 사건만 있어 이 대상자에게 새 사건(진행 중)을 바로 만들 수 있다", async () => {
    // 이후 이슈(#90·#92·#130)의 시험이 시드 위에서 사건을 만들어도 대상자별 진행 중 사건 유일 제약에 걸리지 않습니다.
    const [row] = await db
      .insert(incidents)
      .values({
        displayNo: "FALL-20261208-0001",
        recipientId: SEED_IDS.recipient,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: true,
        traceId: randomBytes(16).toString("hex"),
        sourceEventId: "72000000-0000-4000-8000-000000000001",
        detectedAt: new Date(),
        receivedAt: new Date(),
      })
      .returning({ id: incidents.id });
    expect(row?.id).toBeDefined();
  });

  // ── 완료 조건 2: 두 번 실행해도 중복 없음 ─────────────────────────────────
  it("시드를 두 번 더 실행해도 행이 늘지 않고, 그 사이에 생긴 다른 데이터도 그대로 둔다", async () => {
    const before = await rowCounts();
    const second = await seed();
    const third = await seed();
    expect(Object.values(second.inserted).every((n) => n === 0)).toBe(true);
    expect(Object.values(third.inserted).every((n) => n === 0)).toBe(true);
    expect(await rowCounts()).toEqual(before);
    expect(second.passwordReset).toEqual([]);
    // 앞 시험에서 만든 진행 중 사건은 지워지지 않고(지울 수 없는 표) 그대로입니다.
    const open = await db.select().from(incidents).where(eq(incidents.status, "NOTIFYING_1ST"));
    expect(open).toHaveLength(1);
  });

  it("카메라 연결(#280) 전에 시드한 DB에 다시 실행하면 카메라만 붙고, 이미 있는 연결은 고치지 않는다", async () => {
    // 지난 사건의 카메라 행이 없던 때의 DB를 흉내 냅니다(시험용 임시 DB라서 지워도 됩니다). 그 밖의 행은 건드리지 않습니다.
    await db.delete(incidentDevices);
    const before = await rowCounts();
    const result = await seed();
    expect(result.inserted).toMatchObject({ incident_devices: 2, incidents: 0, incident_actions: 0, reports: 0, users: 0 });
    const rows = await db.select().from(incidentDevices);
    expect(rows).toHaveLength(2);
    // 이미 있는 행은 그대로 둡니다(카메라를 바꿔 두면 다시 실행해도 되돌리지 않습니다).
    await db.update(incidentDevices).set({ deviceId: SEED_IDS.devices.livingRoom }).where(eq(incidentDevices.id, SEED_IDS.incidentDevices.resolved));
    const again = await seed();
    expect(again.inserted.incident_devices).toBe(0);
    const [kept] = await db.select().from(incidentDevices).where(eq(incidentDevices.id, SEED_IDS.incidentDevices.resolved));
    expect(kept?.deviceId).toBe(SEED_IDS.devices.livingRoom);
    await db.update(incidentDevices).set({ deviceId: SEED_IDS.devices.bedroom }).where(eq(incidentDevices.id, SEED_IDS.incidentDevices.resolved));
    expect((await rowCounts()).reduce((a, b) => a + b, 0)).toBe(before.reduce((a, b) => a + b, 0) + 2);
  });

  it("두 번 동시에 실행해도 중복되지 않는다", async () => {
    const before = await rowCounts();
    await Promise.all([seed(), seed()]);
    expect(await rowCounts()).toEqual(before);
  });

  // ── 시드 계정으로 #82 로그인과 GET /users/me ──────────────────────────────
  describe("시드 계정으로 로그인", () => {
    const login = (loginId: string, password: string, clientType: "CARE_APP" | "ADMIN_WEB" = "CARE_APP") =>
      app.inject({
        method: "POST",
        url: "/api/v1/auth/sessions",
        payload: { loginId, password, clientType, ...(clientType === "ADMIN_WEB" ? { tokenDelivery: "COOKIE" } : {}) },
      });
    const meOf = async (loginId: string, password: string, clientType?: "CARE_APP" | "ADMIN_WEB") => {
      const res = await login(loginId, password, clientType);
      expect(res.statusCode).toBe(200);
      const body = LoginResponse.parse((res.json() as { data: unknown }).data);
      const me = await app.inject({ method: "GET", url: "/api/v1/users/me", headers: { authorization: `Bearer ${body.accessToken}` } });
      expect(me.statusCode).toBe(200);
      return { login: body, me: Me.parse((me.json() as { data: unknown }).data) };
    };

    it("1차 담당자: 기관 이름과 알림 배정이 보이고 임시 비밀번호가 아니다", async () => {
      const { login: body, me } = await meOf(SEED_LOGIN_IDS.careWorker, accounts.careWorkerPassword);
      expect(body).toMatchObject({ accountStatus: "ACTIVE", mustChangePassword: false });
      expect(me).toMatchObject({
        id: SEED_IDS.users.careWorker,
        role: "CARE_WORKER",
        status: "ACTIVE",
        agencyName: "시범 기관",
        hasAlertAssignment: true,
        mustChangePassword: false,
      });
    });

    it("2차 담당자: 알림 배정이 보인다", async () => {
      const { me } = await meOf(SEED_LOGIN_IDS.socialWorker, accounts.socialWorkerPassword);
      expect(me).toMatchObject({ role: "SOCIAL_WORKER", agencyName: "시범 기관", hasAlertAssignment: true, mustChangePassword: false });
    });

    it("보호자: 소속 기관과 알림 배정이 없다", async () => {
      const { me } = await meOf(SEED_LOGIN_IDS.guardian, accounts.guardianPassword);
      expect(me).toMatchObject({ role: "GUARDIAN", agencyName: null, hasAlertAssignment: false, mustChangePassword: false });
    });

    it("관리자: 관리자 웹으로 로그인된다", async () => {
      const { me } = await meOf(SEED_LOGIN_IDS.admin, accounts.adminPassword, "ADMIN_WEB");
      expect(me).toMatchObject({ role: "ADMIN", agencyName: null, hasAlertAssignment: false, mustChangePassword: false });
    });

    it("틀린 비밀번호는 거부한다", async () => {
      const res = await login(SEED_LOGIN_IDS.careWorker, "wrong-password");
      expect(res.statusCode).toBe(401);
    });
  });

  // ── 완료 조건 3·4: 개인정보와 비밀값이 없다 ───────────────────────────────
  it("시드에 실제 개인정보가 없다: 이름은 가상 이름, 전화·주소는 가린 값, 이메일은 예약된 시험 도메인이다", async () => {
    const people = await db.select({ name: users.name, phoneEnc: users.phoneEnc }).from(users);
    const [recipient] = await db.select().from(recipients);
    for (const name of [...people.map((p) => p.name), recipient!.name]) {
      expect(name).toMatch(/^가상/);
    }
    for (const enc of [...people.map((p) => p.phoneEnc), recipient!.phoneEnc!]) {
      expect(await cipher.decrypt("phone", enc)).toMatch(/^010-0000-\d{4}$/);
    }
    expect(await cipher.decrypt("address", recipient!.addressDetailEnc)).toContain("가상 주소");
    expect(recipient!.addressRegion).toBe("○○시 ○○동");
    const contacts = JSON.parse(await cipher.decrypt("contact", recipient!.emergencyContactsEnc)) as { name: string; phone: string }[];
    expect(contacts.every((c) => c.name.startsWith("가상") && /^010-0000-\d{4}$/.test(c.phone))).toBe(true);
    const [agency] = await db.select().from(agencies);
    expect(agency!.reportEmail).toMatch(/@example\.test$/);
    // 관리자 이메일은 암호화되어 저장되고 평문이 DB 어디에도 없습니다.
    const [adminRow] = await db.select().from(users).where(eq(users.loginId, SEED_LOGIN_IDS.admin));
    expect(adminRow!.emailEnc).not.toContain(accounts.adminEmail);
    expect(await cipher.decrypt("email", adminRow!.emailEnc!)).toBe(accounts.adminEmail);
  });

  it("비밀번호는 해시로만 저장되고 저장소의 시드 코드와 로컬 환경변수 예시 파일에 비밀번호·이메일 값이 없다", async () => {
    const rows = await db.select({ hash: users.passwordHash }).from(users);
    for (const { hash } of rows) {
      expect(hash).toMatch(/^\$argon2id\$/);
      for (const password of [accounts.adminPassword, accounts.careWorkerPassword, accounts.socialWorkerPassword, accounts.guardianPassword]) {
        expect(hash).not.toContain(password);
      }
    }
    const files = ["backend/api/src/seed/seed.ts", "backend/api/src/seed/ids.ts", "backend/api/src/db/seed.ts", "infra/local/.env.example"];
    for (const file of files) {
      const text = readFileSync(`${REPO_ROOT}${file}`, "utf8");
      // 시드가 읽는 키는 이름만 있고 값이 비어 있어야 합니다.
      for (const line of text.split("\n")) {
        expect(line).not.toMatch(/^\s*SEED_[A-Z_]+=\S/);
      }
      expect(text).not.toMatch(/@(?!example\.test)[a-z0-9-]+\.(com|net|kr|org)\b/i);
    }
  });

  it("실행 결과를 알리는 로그에 비밀번호·이메일 값이 없다", () => {
    const logged = logLines.join("\n");
    expect(logged).not.toBe("");
    for (const secret of [accounts.adminEmail, accounts.adminPassword, accounts.careWorkerPassword, accounts.socialWorkerPassword, accounts.guardianPassword]) {
      expect(logged).not.toContain(secret);
    }
  });

  // ── #92가 이어 쓸 길: 시드 기기의 토큰 ───────────────────────────────────
  it("시드 기기의 토큰을 signDeviceToken으로 만들면 기기 토큰 확인이 통과한다", async () => {
    const [bedroom] = await db.select().from(devices).where(eq(devices.id, SEED_IDS.devices.bedroom));
    expect(bedroom!.tokenId).toBe(SEED_DEVICE_TOKEN_IDS.bedroom);
    const token = signDeviceToken({ deviceId: bedroom!.id, tokenId: bedroom!.tokenId }, SECRET);
    expect(createDeviceTokenVerifier(SECRET)(token)).toEqual({ deviceId: SEED_IDS.devices.bedroom, tokenId: SEED_DEVICE_TOKEN_IDS.bedroom });
  });

  it("시뮬레이터 전용 기기(#92)는 '데모 모드 허용'이 켜져 있고 토큰 식별자가 있으며, 그 토큰도 기기 토큰 확인을 통과한다", async () => {
    const simulators = await db.select().from(devices).where(eq(devices.isDemoModeAllowed, true));
    // 켜진 기기는 시뮬레이터 하나뿐입니다(카메라 두 대는 실제 감지 폰 자리).
    expect(simulators).toHaveLength(1);
    const [simulator] = simulators;
    expect(simulator).toMatchObject({
      id: SEED_IDS.devices.simulator,
      recipientId: SEED_IDS.recipient,
      status: "ACTIVE",
      tokenId: SEED_DEVICE_TOKEN_IDS.simulator,
      revokedAt: null,
    });
    const token = signDeviceToken({ deviceId: simulator!.id, tokenId: simulator!.tokenId }, SECRET);
    expect(createDeviceTokenVerifier(SECRET)(token)).toEqual({ deviceId: SEED_IDS.devices.simulator, tokenId: SEED_DEVICE_TOKEN_IDS.simulator });
  });

  it("관리자 모의 낙상(#415)이 고를 수 있는 기기(`is_simulator`)는 시뮬레이터 기기 하나뿐이다", async () => {
    const simulators = await db.select({ id: devices.id }).from(devices).where(eq(devices.isSimulator, true));
    expect(simulators).toEqual([{ id: SEED_IDS.devices.simulator }]);
  });

  it("시뮬레이터 전용 대상자 폰(#170)이 시드 대상자에 한 대 있고, 그 토큰이 대상자 폰 토큰 확인을 통과한다", async () => {
    const phones = await db.select().from(schema.recipientDevices).where(eq(schema.recipientDevices.recipientId, SEED_IDS.recipient));
    expect(phones).toHaveLength(1);
    expect(phones[0]).toMatchObject({ id: SEED_IDS.recipientPhones.simulator, tokenId: SEED_RECIPIENT_PHONE_TOKEN_IDS.simulator, revokedAt: null });
    const token = signRecipientDeviceToken({ recipientDeviceId: SEED_IDS.recipientPhones.simulator, tokenId: SEED_RECIPIENT_PHONE_TOKEN_IDS.simulator }, SECRET);
    expect(await authenticateRecipientDevice({ db, jwtSecret: SECRET }, token)).toEqual({ recipientDeviceId: SEED_IDS.recipientPhones.simulator, recipientId: SEED_IDS.recipient });
  });

  // ── 비밀번호를 잊었을 때: 시드로 다시 넣기(F-AUTH-09) ─────────────────────
  it("환경변수의 비밀번호를 바꿔 다시 실행하면 그 계정만 새 비밀번호가 되고 잠금과 갱신 토큰이 풀린다", async () => {
    const before = await rowCounts();
    await db.insert(refreshTokens).values({
      userId: SEED_IDS.users.careWorker,
      tokenHash: randomBytes(16).toString("hex"),
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await db.update(users).set({ failedLoginCount: 3, lockedUntil: new Date(Date.now() + 600_000) }).where(eq(users.id, SEED_IDS.users.careWorker));
    const next = { ...accounts, careWorkerPassword: randomPassword() };

    const result = await seed(next);
    expect(result.passwordReset).toEqual([SEED_LOGIN_IDS.careWorker]);
    expect(await rowCounts()).toEqual(before);

    const [row] = await db.select().from(users).where(eq(users.id, SEED_IDS.users.careWorker));
    expect(row).toMatchObject({ failedLoginCount: 0, lockedUntil: null, mustChangePassword: false });
    const revoked = await db.select({ revokedAt: refreshTokens.revokedAt }).from(refreshTokens).where(eq(refreshTokens.userId, SEED_IDS.users.careWorker));
    expect(revoked.length).toBeGreaterThan(0);
    expect(revoked.every((r) => r.revokedAt !== null)).toBe(true);

    const ok = await app.inject({ method: "POST", url: "/api/v1/auth/sessions", payload: { loginId: SEED_LOGIN_IDS.careWorker, password: next.careWorkerPassword, clientType: "CARE_APP" } });
    expect(ok.statusCode).toBe(200);
    const old = await app.inject({ method: "POST", url: "/api/v1/auth/sessions", payload: { loginId: SEED_LOGIN_IDS.careWorker, password: accounts.careWorkerPassword, clientType: "CARE_APP" } });
    expect(old.statusCode).toBe(401);
    accounts = next;
  });

  it("같은 비밀번호로 다시 실행하면 비밀번호 해시를 건드리지 않는다", async () => {
    const before = await db.select({ id: users.id, hash: users.passwordHash }).from(users).where(inArray(users.id, Object.values(SEED_IDS.users)));
    await seed();
    const after = await db.select({ id: users.id, hash: users.passwordHash }).from(users).where(inArray(users.id, Object.values(SEED_IDS.users)));
    expect(new Map(after.map((r) => [r.id, r.hash]))).toEqual(new Map(before.map((r) => [r.id, r.hash])));
  });

  // ── 완료 조건 5: 명령 한 번(`pnpm db:seed`와 같은 진입점)으로 들어간다 ──────
  describe("명령 진입점(src/db/seed.ts)", () => {
    const run = (databaseUrl: string, extra: Record<string, string>) =>
      spawnSync(process.execPath, ["--import", "tsx", "src/db/seed.ts"], {
        cwd: API_DIR,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_ENV: "test",
          DB_URL: databaseUrl,
          // 개발자의 infra/local/.env가 값을 채워 두었어도 이 시험에는 쓰이지 않게, 먼저 빈 값으로 고정합니다(이미 설정된 값은 덮지 않음).
          SEED_ADMIN_EMAIL: "",
          SEED_ADMIN_PASSWORD: "",
          SEED_CARE_WORKER_PASSWORD: "",
          SEED_SOCIAL_WORKER_PASSWORD: "",
          SEED_GUARDIAN_PASSWORD: "",
          FIELD_ENCRYPTION_LOCAL_KEY: "",
          ...extra,
        },
      });

    let cliDbName: string;
    let cliUrl: string;
    let cliPool: pg.Pool;

    beforeAll(async () => {
      cliDbName = `ai_care_test_${randomBytes(6).toString("hex")}`;
      const admin = new pg.Client({ connectionString: TEST_DB_URL });
      await admin.connect();
      await admin.query(`CREATE DATABASE ${cliDbName}`);
      await admin.end();
      const url = new URL(TEST_DB_URL as string);
      url.pathname = `/${cliDbName}`;
      cliUrl = url.toString();
      cliPool = new pg.Pool({ connectionString: cliUrl });
      cliPool.on("error", () => {});
      await migrateUp(cliPool);
    });

    afterAll(async () => {
      await cliPool?.end();
      const admin = new pg.Client({ connectionString: TEST_DB_URL });
      await admin.connect();
      await admin.query(`DROP DATABASE IF EXISTS ${cliDbName} WITH (FORCE)`);
      await admin.end();
    });

    const userCount = async () => (await cliPool.query<{ n: string }>("SELECT count(*) AS n FROM users")).rows[0]!.n;

    it("비밀번호·이메일 키가 비어 있으면 아무것도 넣지 않고 빠진 키 이름만 알린다", async () => {
      const result = run(cliUrl, {});
      expect(result.status).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      for (const name of ["SEED_ADMIN_EMAIL", "SEED_ADMIN_PASSWORD", "SEED_CARE_WORKER_PASSWORD", "SEED_SOCIAL_WORKER_PASSWORD", "SEED_GUARDIAN_PASSWORD", "FIELD_ENCRYPTION_LOCAL_KEY"]) {
        expect(output).toContain(name);
      }
      expect(await userCount()).toBe("0");
    });

    it("일부만 비어 있어도 아무것도 넣지 않는다", async () => {
      const acc = newAccounts();
      const result = run(cliUrl, {
        SEED_ADMIN_EMAIL: acc.adminEmail,
        SEED_ADMIN_PASSWORD: acc.adminPassword,
        SEED_CARE_WORKER_PASSWORD: acc.careWorkerPassword,
        SEED_SOCIAL_WORKER_PASSWORD: acc.socialWorkerPassword,
        FIELD_ENCRYPTION_LOCAL_KEY: key.toString("base64"),
      });
      expect(result.status).toBe(0);
      const output = `${result.stdout}\n${result.stderr}`;
      expect(output).toContain("SEED_GUARDIAN_PASSWORD");
      expect(output).not.toContain(acc.adminPassword);
      expect(await userCount()).toBe("0");
    });

    it("값이 모두 있으면 한 번에 들어가고, 다시 실행해도 같고, 출력에 값이 없다", async () => {
      const acc = newAccounts();
      const env = {
        SEED_ADMIN_EMAIL: acc.adminEmail,
        SEED_ADMIN_PASSWORD: acc.adminPassword,
        SEED_CARE_WORKER_PASSWORD: acc.careWorkerPassword,
        SEED_SOCIAL_WORKER_PASSWORD: acc.socialWorkerPassword,
        SEED_GUARDIAN_PASSWORD: acc.guardianPassword,
        FIELD_ENCRYPTION_LOCAL_KEY: key.toString("base64"),
      };
      const first = run(cliUrl, env);
      expect(first.status).toBe(0);
      expect(await userCount()).toBe("4");
      const second = run(cliUrl, env);
      expect(second.status).toBe(0);
      expect(await userCount()).toBe("4");
      for (const out of [first, second]) {
        const output = `${out.stdout}\n${out.stderr}`;
        for (const secret of Object.values(acc)) {
          expect(output).not.toContain(secret);
        }
      }
      for (const table of ["agencies", "recipients", "devices", "incidents", "reports", "visit_logs"]) {
        const n = (await cliPool.query<{ n: string }>(`SELECT count(*) AS n FROM ${table}`)).rows[0]!.n;
        expect(Number(n), table).toBeGreaterThan(0);
      }
    });

    it("키 값이 잘못되면 실패로 끝나고 값은 출력하지 않는다", async () => {
      const acc = newAccounts();
      const result = run(cliUrl, {
        SEED_ADMIN_EMAIL: "not-an-email",
        SEED_ADMIN_PASSWORD: acc.adminPassword,
        SEED_CARE_WORKER_PASSWORD: acc.careWorkerPassword,
        SEED_SOCIAL_WORKER_PASSWORD: acc.socialWorkerPassword,
        SEED_GUARDIAN_PASSWORD: acc.guardianPassword,
        FIELD_ENCRYPTION_LOCAL_KEY: key.toString("base64"),
      });
      expect(result.status).toBe(1);
      expect(`${result.stdout}${result.stderr}`).toContain("SEED_ADMIN_EMAIL");
      expect(`${result.stdout}${result.stderr}`).not.toContain("not-an-email");
    });
  });
});

import { randomBytes, randomUUID } from "node:crypto";
import { EmergencyCallDetail, EmergencyCallListItem, FailedNotificationListItem, IncidentListItem, TimelineEntry } from "@ai-care/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig, type AuditLog, type Logger } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox, type Outbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";

// 이슈 #137 완료 조건을 실제 PostgreSQL로 확인합니다(관리자 사건 목록·타임라인·모의 119 접수 내역·발송 실패 이력). `TEST_DB_URL`이 있을 때만 돕니다.
// 119 접수(#104), 발송·실패 처리(#102·#106), 조치(#108)가 하는 일은 행을 직접 넣어 만듭니다(다른 이슈의 일을 앞당겨 만들지 않음).
// 사람·주소·전화번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const ADDRESS_PLAIN = "가상아파트 비밀동 999호";
const PHONE_PLAIN = "010-9999-8888";
const TITLE_PLAIN = "가상 긴급 알림 제목";
const BODY_PLAIN = "가상대상자님 낙상 감지 본문";

const { agencies, auditLogs, devices, emergencyCalls, guardians, incidentActions, incidentDevices, incidentEvents, incidents, notificationEvents, notifications, recipientAssignments, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type IncidentInsert = typeof incidents.$inferInsert;

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
  meta?: { nextCursor?: string | null; traceId: string };
}

const secondsAgo = (seconds: number) => sql`now() - make_interval(secs => ${seconds})` as unknown as Date;

describe.skipIf(!TEST_DB_URL)("관리자 사건·119·발송 실패 이력 (#137)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let otherAgencyId: string;
  const logLines: string[] = [];
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
  /** 조치 경로를 등록하려면 필요합니다. 이 시험에서 조치는 모두 거부되므로 아무것도 발행하지 않습니다. */
  let outbox: Outbox;

  function logger(lines: string[]): Logger {
    return createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) });
  }

  async function makeApp(extra: { auditLog?: AuditLog; cipher?: typeof cipher } = {}) {
    return buildApp({
      logger: logger(logLines),
      checkDatabase: async () => undefined,
      incidents: { db, config, jwtSecret: SECRET, cipher: extra.cipher ?? cipher, logger: logger(logLines), auditLog: extra.auditLog },
      actions: { db, outbox, config, jwtSecret: SECRET, logger: logger(logLines), emergencyCall: null },
      notifications: { db, outbox, config, jwtSecret: SECRET, ackTokenSecret: SECRET, logger: logger(logLines) },
    });
  }

  beforeAll(async () => {
    dbName = `ai_care_test_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const url = new URL(TEST_DB_URL as string);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger: createLogger({ service: "test", write: () => undefined }) });
    const rows = await db
      .insert(agencies)
      .values([
        { sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" },
        { sido: "서울특별시", sigungu: "중구", name: "다른 테스트 기관", reportEmail: "other@example.test", phone: "02-000-0001" },
      ])
      .returning();
    agencyId = rows[0]!.id;
    otherAgencyId = rows[1]!.id;
    app = await makeApp();
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  // ── 도우미 ─────────────────────────────────────────────────────────────
  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role, agency: string | null = agencyId) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: `가상${role}${randomBytes(2).toString("hex")}`,
        phoneEnc: await cipher.encrypt("phone", PHONE_PLAIN),
        role,
        status: "ACTIVE",
        agencyId: agency,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return row!;
  }
  type User = Awaited<ReturnType<typeof makeUser>>;
  const asToken = (user: User) => tokenOf(user.id, user.role);

  async function req(method: "GET" | "POST", url: string, token: string | null, instance: FastifyInstance = app, payload?: unknown) {
    const res = await instance.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload ? { payload: payload as object } : {}) });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body, headers: res.headers };
  }

  async function makeRecipient(agency = agencyId, name = `가상대상자${randomBytes(2).toString("hex")}`) {
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(3).toString("hex").toUpperCase()}`,
        name,
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: await cipher.encrypt("address", ADDRESS_PLAIN),
        phoneEnc: await cipher.encrypt("phone", PHONE_PLAIN),
        agencyId: agency,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", "[]"),
        livingNotes: "가상 생활환경 메모",
        healthNotesEnc: await cipher.encrypt("health", "가상 기저질환 메모"),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    return row!;
  }

  /** 1차·2차가 배정된 대상자와 카메라, 배정되지 않은 담당자 */
  async function setup(agency = agencyId) {
    const recipient = await makeRecipient(agency);
    const primary = await makeUser("CARE_WORKER", agency);
    const secondary = await makeUser("CARE_WORKER", agency);
    const outsider = await makeUser("CARE_WORKER", agency);
    await db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: primary.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: secondary.id, alertPriority: 2 },
    ]);
    const [camera] = await db
      .insert(devices)
      .values({ recipientId: recipient.id, location: "LIVING_ROOM", label: "거실", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" })
      .returning();
    return { recipient, primary, secondary, outsider, camera: camera! };
  }
  type World = Awaited<ReturnType<typeof setup>>;

  async function makeIncident(s: World, overrides: Partial<IncidentInsert> = {}) {
    const [row] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261208-${randomBytes(4).toString("hex")}`,
        recipientId: s.recipient.id,
        type: "FALL",
        // 같은 대상자에 `NOTIFYING_1ST`·`NOTIFYING_2ND` 사건은 하나뿐이라(부분 유일 색인) 기본을 `ESCALATED_119`로 둡니다.
        status: "ESCALATED_119",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: secondsAgo(600),
        receivedAt: new Date(),
        currentStep: 2,
        timerPhase: null,
        score: 82,
        verification: "OK",
        features: { hipDropSpeed: 1.8 },
        ...overrides,
      })
      .returning();
    await db.insert(incidentDevices).values({ incidentId: row!.id, deviceId: s.camera.id, eventId: randomUUID(), eventType: "FALL", detectedAt: row!.detectedAt });
    return row!;
  }

  async function makeNotification(incidentId: string | null, userId: string | null, overrides: Partial<typeof notifications.$inferInsert> = {}) {
    const [row] = await db
      .insert(notifications)
      .values({ userId, incidentId, type: "INCIDENT_STEP", channel: "EMERGENCY", step: 1, status: "SENT", title: TITLE_PLAIN, body: BODY_PLAIN, ...overrides })
      .returning();
    return row!;
  }

  async function addEvent(notificationId: string, status: "SENT" | "DELIVERED" | "READ" | "FAILED" | "QUEUED" | "ACTED", ago: number) {
    const [row] = await db
      .insert(notificationEvents)
      .values({ notificationId, status, occurredAt: secondsAgo(ago), source: status === "DELIVERED" || status === "READ" ? "APP" : "WORKER" })
      .returning();
    return row!;
  }

  /** 접수 기록을 행으로 직접 넣습니다(#104가 하는 일). 신고 내용은 #104와 같은 모양으로 암호화합니다. */
  async function makeCall(s: World, incident: { id: string; detectedAt: Date }, overrides: Partial<typeof emergencyCalls.$inferInsert> = {}, encryptWith = cipher) {
    const payload = {
      name: s.recipient.name,
      address: { region: s.recipient.addressRegion, detail: ADDRESS_PLAIN },
      age: 81,
      gender: "여",
      detectedAt: incident.detectedAt.toISOString(),
      situation: "낙상 감지, 무응답, 재확인 위험 지속",
    };
    const [row] = await db
      .insert(emergencyCalls)
      .values({
        incidentId: incident.id,
        trigger: "NO_RESPONSE",
        payloadEnc: await encryptWith.encrypt("emergency_call", JSON.stringify(payload)),
        sentAt: secondsAgo(60),
        result: "ACCEPTED",
        acceptedAt: secondsAgo(60),
        acceptNo: "100200300400",
        ...overrides,
      })
      .returning();
    return row!;
  }

  const auditRows = (incidentId: string) => db.select().from(auditLogs).where(and(eq(auditLogs.targetId, incidentId), eq(auditLogs.action, "INCIDENT_ADDRESS_VIEWED")));

  async function listAll(path: string, token: string, pageSize: number) {
    const items: Array<{ id: string; mockFall?: unknown }> = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 50; guard += 1) {
      const sep = path.includes("?") ? "&" : "?";
      const res: Awaited<ReturnType<typeof req>> = await req("GET", `${path}${sep}limit=${pageSize}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, token);
      expect(res.status, res.raw).toBe(200);
      items.push(...res.body.data);
      cursor = res.body.meta?.nextCursor ?? null;
      if (cursor === null) return items;
    }
    throw new Error("끝나지 않는 커서");
  }

  // ── 사건 목록(관리자) ───────────────────────────────────────────────────
  describe("GET /incidents (관리자, AD-060)", () => {
    it("관리자는 배정이 없어도 자기 기관의 모든 사건을 보고, 다른 기관의 사건은 보지 못한다. 기관이 없는 관리자는 모두 본다", async () => {
      const mine = await setup();
      const theirs = await setup(otherAgencyId);
      const a = await makeIncident(mine);
      const b = await makeIncident(theirs);
      const admin = await makeUser("ADMIN");
      const rootAdmin = await makeUser("ADMIN", null);

      const adminIds = (await listAll("/incidents", asToken(admin), 100)).map((i) => i.id);
      expect(adminIds).toContain(a.id);
      expect(adminIds).not.toContain(b.id);
      const rootIds = (await listAll("/incidents", asToken(rootAdmin), 100)).map((i) => i.id);
      expect(rootIds).toEqual(expect.arrayContaining([a.id, b.id]));
      // 배정되지 않은 담당자는 지금처럼 보지 못합니다.
      expect((await listAll("/incidents", asToken(mine.outsider), 100)).map((i) => i.id)).not.toContain(a.id);
    });

    it("대상자 성명은 그대로 주고, 줄에 상세 주소·전화번호가 없으며 myPermissions는 늘 RECORD다", async () => {
      const s = await setup();
      const incident = await makeIncident(s);
      await makeCall(s, incident);
      const admin = await makeUser("ADMIN");
      const res = await req("GET", `/incidents?recipientId=${s.recipient.id}`, asToken(admin));
      expect(res.status, res.raw).toBe(200);
      const row = res.body.data[0];
      expect(IncidentListItem.safeParse(row).success).toBe(true);
      expect(row.recipient).toEqual({ id: s.recipient.id, name: s.recipient.name });
      expect(row.myPermissions).toEqual({ view: "RECORD", contactViewUntil: null });
      expect(row.emergencyCall).toEqual({ trigger: "NO_RESPONSE", isAccepted: true });
      expect(Object.keys(row).sort()).toEqual(
        ["action", "cameras", "chain", "closeMethod", "detectedAt", "displayNo", "emergencyCall", "id", "isTest", "mockFall", "myPermissions", "outcome", "recipient", "status", "type"].sort(),
      );
      expect(res.raw).not.toContain(ADDRESS_PLAIN);
      expect(res.raw).not.toContain(PHONE_PLAIN);
    });

    it("모의 낙상 사건은 mockFall에 각본과 누른 관리자를 싣고 일반 사건은 null이다. 담당자 목록·상세와 보호자 상세에는 키가 없다 (#1133)", async () => {
      const s = await setup();
      const admin = await makeUser("ADMIN");
      const guardian = await makeUser("GUARDIAN");
      await db.insert(guardians).values({ recipientId: s.recipient.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
      const lying = await makeIncident(s, { isTest: true, mockFallScenario: "LYING", mockFallRequestedBy: admin.id });
      const recover = await makeIncident(s, { isTest: true, mockFallScenario: "RECOVER", mockFallRequestedBy: admin.id });
      const real = await makeIncident(s);

      const path = `/incidents?recipientId=${s.recipient.id}`;
      const adminRows = await listAll(path, asToken(admin), 20);
      expect(adminRows).toHaveLength(3);
      for (const row of adminRows) expect(IncidentListItem.safeParse(row).success).toBe(true);
      const mockFallById = new Map(adminRows.map((row) => [row.id, row.mockFall]));
      expect(mockFallById.get(lying.id)).toEqual({ scenario: "LYING", requestedBy: admin.id });
      expect(mockFallById.get(recover.id)).toEqual({ scenario: "RECOVER", requestedBy: admin.id });
      expect(mockFallById.get(real.id)).toBeNull();

      const staffRows = await listAll(path, asToken(s.primary), 20);
      expect(staffRows.map((row) => row.id).sort()).toEqual([lying.id, recover.id, real.id].sort());
      for (const row of staffRows) expect(row).not.toHaveProperty("mockFall");
      for (const user of [s.primary, guardian]) {
        const detail = await req("GET", `/incidents/${lying.id}`, asToken(user));
        expect(detail.status, detail.raw).toBe(200);
        expect(detail.body.data).not.toHaveProperty("mockFall");
      }
    });

    it("상태·종류·테스트 여부·다음 동작으로 거르고, 진행 중 사건이 끝난 사건보다 앞에 온다", async () => {
      const s = await setup();
      const closed = await makeIncident(s, { status: "RESOLVED", closedAt: secondsAgo(100), closeMethod: "VISIT", detectedAt: secondsAgo(30) });
      const open = await makeIncident(s, { status: "NOTIFYING_2ND", timerPhase: "RECHECK", timerDueAt: secondsAgo(-60), detectedAt: secondsAgo(900) });
      const test = await makeIncident(s, { isTest: true, type: "HELP_REQUEST", status: "RECOVERY_PENDING", timerPhase: "RECOVERY_RENOTICE" });
      const admin = await makeUser("ADMIN");
      const ids = async (query: string) => (await listAll(`/incidents?recipientId=${s.recipient.id}${query}`, asToken(admin), 2)).map((i) => i.id);

      const all = await ids("");
      expect(all).toHaveLength(3);
      expect(all.indexOf(open.id)).toBeLessThan(all.indexOf(closed.id));
      expect(await ids("&status=RESOLVED")).toEqual([closed.id]);
      expect((await ids("&status=NOTIFYING_2ND&status=RECOVERY_PENDING")).sort()).toEqual([open.id, test.id].sort());
      expect(await ids("&type=HELP_REQUEST")).toEqual([test.id]);
      // `isTest=true`는 테스트 사건도 넣고, `false`는 뺍니다(명세 06장 1, 담당자 목록과 같은 규칙).
      expect(await ids("&isTest=true")).toHaveLength(3);
      expect((await ids("&isTest=false")).sort()).toEqual([closed.id, open.id].sort());
      expect(await ids("&nextPhase=RECHECK")).toEqual([open.id]);
      expect(await ids("&nextPhase=CALL_HOLD")).toEqual([]);
      expect((await req("GET", "/incidents?nextPhase=REALERT", asToken(admin))).status).toBe(400);
    });

    it("진행 중 → 끝난 사건, 그 안에서 감지 최신순이고, 커서로 이어 받아도 겹치거나 빠지지 않는다", async () => {
      const s = await setup();
      const made = {
        closedNew: await makeIncident(s, { status: "RESOLVED", closedAt: secondsAgo(10), closeMethod: "VISIT", detectedAt: secondsAgo(20) }),
        openOld: await makeIncident(s, { status: "NOTIFYING_1ST", detectedAt: secondsAgo(900) }),
        closedOld: await makeIncident(s, { status: "DISMISSED", closedAt: secondsAgo(700), closeMethod: "PHONE", detectedAt: secondsAgo(800) }),
        openNew: await makeIncident(s, { status: "ESCALATED_119", detectedAt: secondsAgo(100) }),
        // 감지 시각이 같은 두 줄은 ID로 순서가 정해집니다.
        sameA: await makeIncident(s, { status: "RESOLVED", closedAt: secondsAgo(5), closeMethod: "VISIT" }),
        sameB: await makeIncident(s, { status: "RESOLVED", closedAt: secondsAgo(5), closeMethod: "VISIT" }),
      };
      await db.update(incidents).set({ detectedAt: new Date("2026-01-01T00:00:00.123Z") }).where(inArray(incidents.id, [made.sameA.id, made.sameB.id]));
      const admin = await makeUser("ADMIN");
      const path = `/incidents?recipientId=${s.recipient.id}`;
      const same = [made.sameA.id, made.sameB.id].sort().reverse();
      const expected = [made.openNew.id, made.openOld.id, made.closedNew.id, made.closedOld.id, ...same];
      for (const pageSize of [1, 2, 4, 20]) {
        expect((await listAll(path, asToken(admin), pageSize)).map((i) => i.id), `limit=${pageSize}`).toEqual(expected);
      }
      // 틀린 커서와 담당자 목록의 커서 모양은 400입니다.
      const bad = Buffer.from(JSON.stringify({ k: "2:000000000000001:x" })).toString("base64url");
      expect((await req("GET", `${path}&cursor=${bad}`, asToken(admin))).status).toBe(400);
      expect((await req("GET", `${path}&cursor=zzz`, asToken(admin))).status).toBe(400);
    });

    it("보호자는 목록을 부르지 못하고, 관리자도 사건 상세·열람 연장은 부르지 못한다", async () => {
      const s = await setup();
      const incident = await makeIncident(s);
      const admin = await makeUser("ADMIN");
      const guardian = await makeUser("GUARDIAN");
      expect((await req("GET", "/incidents", asToken(guardian))).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      for (const res of [await req("GET", `/incidents/${incident.id}`, asToken(admin)), await req("POST", `/incidents/${incident.id}/contact-view-extensions`, asToken(admin))]) {
        expect(res.status).toBe(403);
        expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      }
    });
  });

  // ── 조치 거부 ───────────────────────────────────────────────────────────
  describe("관리자는 조회만 한다 (완료 조건 4)", () => {
    it("관리자 토큰으로 사건 조치 API를 부르면 403이고 조치와 사건 상태가 그대로다", async () => {
      const s = await setup();
      const incident = await makeIncident(s);
      const admin = await makeUser("ADMIN");
      for (const action of [
        { actionType: "ON_SITE", closeMethod: "VISIT", clientRequestId: randomUUID() },
        { actionType: "FALSE_ALARM", closeMethod: "SCREEN_ONLY", clientRequestId: randomUUID() },
        { actionType: "CALL_119", clientRequestId: randomUUID() },
      ]) {
        const res = await req("POST", `/incidents/${incident.id}/actions`, asToken(admin), app, action);
        expect(res.status, res.raw).toBe(403);
        expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      }
      expect(await db.select().from(incidentActions).where(eq(incidentActions.incidentId, incident.id))).toHaveLength(0);
      const [after] = await db.select({ status: incidents.status }).from(incidents).where(eq(incidents.id, incident.id));
      expect(after!.status).toBe("ESCALATED_119");
    });
  });

  // ── 타임라인 ────────────────────────────────────────────────────────────
  describe("GET /incidents/{incidentId}/timeline", () => {
    async function story() {
      const s = await setup();
      const incident = await makeIncident(s, { status: "RESOLVED", closedAt: secondsAgo(100), closedBy: s.secondary.id, closeMethod: "VISIT", outcome: "REAL_FALL", outcomeAt: secondsAgo(50), outcomeBy: s.secondary.id });
      const first = await makeNotification(incident.id, s.primary.id, { step: 1 });
      const second = await makeNotification(incident.id, s.secondary.id, { step: 2, status: "ACTED" });
      const events = {
        queued: await addEvent(first.id, "QUEUED", 595),
        sent1: await addEvent(first.id, "SENT", 590),
        delivered1: await addEvent(first.id, "DELIVERED", 585),
        failed1: await addEvent(first.id, "FAILED", 500),
        sent2: await addEvent(second.id, "SENT", 400),
        delivered2: await addEvent(second.id, "DELIVERED", 395),
        read2: await addEvent(second.id, "READ", 390),
        acted2: await addEvent(second.id, "ACTED", 100),
      };
      await db.insert(incidentEvents).values([
        { incidentId: incident.id, kind: "STEP_CHANGED", detail: { reason: "READ_TIMEOUT", fromStep: 1, toStep: 2 }, occurredAt: secondsAgo(410) },
        { incidentId: incident.id, kind: "RECHECK", detail: { result: "DANGER_PERSISTS" }, occurredAt: secondsAgo(300) },
        { incidentId: incident.id, kind: "CALL_HOLD", detail: { reason: "DAILY_CAP" }, occurredAt: secondsAgo(290) },
        { incidentId: incident.id, kind: "ESCALATED_119", detail: { trigger: "NO_RESPONSE" }, occurredAt: secondsAgo(200) },
        { incidentId: incident.id, kind: "CALL_ACCEPTED", detail: { trigger: "NO_RESPONSE" }, occurredAt: secondsAgo(195) },
        // 타임라인 종류(06장 8-6)에 없는 이력은 나오지 않아야 합니다.
        { incidentId: incident.id, kind: "MODE_STARTED", detail: { deviceCount: 1 }, occurredAt: secondsAgo(598) },
        { incidentId: incident.id, kind: "RECHECK_DATA_REJECTED", detail: { reason: "SEQ" }, occurredAt: secondsAgo(310) },
      ]);
      await db.insert(incidentActions).values({ incidentId: incident.id, userId: s.secondary.id, actionType: "ON_SITE", closeMethod: "VISIT", memo: "가상 메모", clientRequestId: randomUUID(), actedAt: secondsAgo(101) });
      return { s, incident, first, second, events };
    }

    it("감지부터 종료까지 시간순으로 주고, 발송·도착·열람·실패 시각이 notification_events와 일치한다 (완료 조건 3)", async () => {
      const { s, incident, first, second, events } = await story();
      const admin = await makeUser("ADMIN");
      const res = await req("GET", `/incidents/${incident.id}/timeline`, asToken(admin));
      expect(res.status, res.raw).toBe(200);
      const rows: TimelineEntry[] = res.body.data;
      for (const row of rows) expect(TimelineEntry.safeParse(row).success, JSON.stringify(row)).toBe(true);

      expect(rows.map((r) => r.kind)).toEqual([
        "DETECTED", "PUSH_SENT", "PUSH_DELIVERED", "PUSH_FAILED", "STEP_CHANGED", "PUSH_SENT", "PUSH_DELIVERED", "PUSH_READ", "RECHECK", "CALL_HOLD", "ESCALATED_119", "CALL_ACCEPTED", "ACTION", "CLOSED", "OUTCOME",
      ]);
      const times = rows.map((r) => Date.parse(r.at));
      expect([...times].sort((x, y) => x - y)).toEqual(times);
      expect(rows.every((r) => r.source === "AUTO")).toBe(true);

      // 알림 이력의 시각은 `notification_events.occurred_at` 그대로입니다.
      const pushAt = (notificationId: string, kind: string) => rows.find((r) => r.kind === kind && r.detail.notificationId === notificationId)?.at;
      expect(pushAt(first.id, "PUSH_SENT")).toBe(events.sent1.occurredAt.toISOString());
      expect(pushAt(first.id, "PUSH_DELIVERED")).toBe(events.delivered1.occurredAt.toISOString());
      expect(pushAt(first.id, "PUSH_FAILED")).toBe(events.failed1.occurredAt.toISOString());
      expect(pushAt(second.id, "PUSH_SENT")).toBe(events.sent2.occurredAt.toISOString());
      expect(pushAt(second.id, "PUSH_DELIVERED")).toBe(events.delivered2.occurredAt.toISOString());
      expect(pushAt(second.id, "PUSH_READ")).toBe(events.read2.occurredAt.toISOString());
      const stored = await db.select().from(notificationEvents).innerJoin(notifications, eq(notifications.id, notificationEvents.notificationId)).where(eq(notifications.incidentId, incident.id));
      const pushRows = rows.filter((r) => r.kind.startsWith("PUSH_"));
      // `QUEUED`·`ACTED`를 뺀 이력이 한 줄씩입니다.
      expect(pushRows).toHaveLength(stored.filter((e) => !["QUEUED", "ACTED"].includes(e.notification_events.status)).length);

      expect(rows[0]).toMatchObject({ at: incident.detectedAt.toISOString(), detail: { type: "FALL", deviceLabel: "거실" } });
      expect(rows.find((r) => r.kind === "PUSH_SENT")?.detail).toMatchObject({ step: 1, type: "INCIDENT_STEP", receiverRole: "CARE_WORKER" });
      expect(rows.find((r) => r.kind === "RECHECK")?.detail).toEqual({ result: "DANGER_PERSISTS" });
      expect(rows.find((r) => r.kind === "CALL_HOLD")?.detail).toEqual({ reason: "DAILY_CAP" });
      expect(rows.find((r) => r.kind === "ACTION")?.detail).toMatchObject({ actionType: "ON_SITE", closeMethod: "VISIT", actedBy: s.secondary.id });
      expect(rows.find((r) => r.kind === "CLOSED")?.detail).toEqual({ status: "RESOLVED", closeMethod: "VISIT" });
      expect(rows.find((r) => r.kind === "OUTCOME")?.detail).toEqual({ outcome: "REAL_FALL" });
    });

    it("이름·주소·전화번호·알림 문구·조치 메모가 없다", async () => {
      const { s, incident } = await story();
      const res = await req("GET", `/incidents/${incident.id}/timeline`, asToken(await makeUser("ADMIN")));
      for (const secret of [s.recipient.name, s.primary.name, s.secondary.name, ADDRESS_PLAIN, PHONE_PLAIN, TITLE_PLAIN, BODY_PLAIN, "가상 메모"]) {
        expect(res.raw).not.toContain(secret);
      }
    });

    it("incident_events.detail은 종류별 허용 목록의 키만, 값이 숫자·불리언·코드일 때만 내보낸다", async () => {
      const s = await setup();
      const incident = await makeIncident(s, { status: "NOTIFYING_2ND", detectedAt: secondsAgo(600) });
      await db.insert(incidentEvents).values([
        // 허용 목록에 없는 키와, 허용된 키라도 문장인 값은 나가지 않아야 합니다.
        { incidentId: incident.id, kind: "STEP_CHANGED", detail: { reason: "READ_TIMEOUT", fromStep: 1, toStep: 2, memo: "가상 비밀 메모", toPhase: "문장으로 된 값입니다" }, occurredAt: secondsAgo(500) },
        { incidentId: incident.id, kind: "CALL_HOLD", detail: { reason: "DAILY_CAP", reasons: ["DAILY_CAP", "LOW_SCORE"], waitMin: 5, internal: { nested: "가상 비밀 값" } }, occurredAt: secondsAgo(400) },
        // 종류에 따로 둔 키가 없으면 공통 키(사유·단계 코드)만 나갑니다.
        { incidentId: incident.id, kind: "RECOVERED", detail: { text: "가상 비밀 메모 글", reason: "SELF_CONFIRM" }, occurredAt: secondsAgo(300) },
      ]);
      const res = await req("GET", `/incidents/${incident.id}/timeline`, asToken(await makeUser("ADMIN")));
      expect(res.status, res.raw).toBe(200);
      const rows: TimelineEntry[] = res.body.data;
      expect(rows.find((r) => r.kind === "STEP_CHANGED")?.detail).toEqual({ reason: "READ_TIMEOUT", fromStep: 1, toStep: 2 });
      expect(rows.find((r) => r.kind === "CALL_HOLD")?.detail).toEqual({ reason: "DAILY_CAP", reasons: ["DAILY_CAP", "LOW_SCORE"], waitMin: 5 });
      expect(rows.find((r) => r.kind === "RECOVERED")?.detail).toEqual({ reason: "SELF_CONFIRM" });
      expect(res.raw).not.toContain("가상 비밀");
      expect(res.raw).not.toContain("문장으로 된 값");
    });

    it("타임라인을 불러도 사건·이력·알림 행이 바뀌지 않는다", async () => {
      const { incident } = await story();
      const count = async () => ({
        events: (await db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incident.id))).length,
        updatedAt: (await db.select({ at: incidents.updatedAt }).from(incidents).where(eq(incidents.id, incident.id)))[0]!.at.getTime(),
      });
      const before = await count();
      await req("GET", `/incidents/${incident.id}/timeline`, asToken(await makeUser("ADMIN")));
      expect(await count()).toEqual(before);
    });

    it("배정된 담당자는 받고, 배정되지 않은 담당자는 403, 보호자는 403, 토큰이 없으면 401, 없는 사건과 다른 기관 관리자는 404다", async () => {
      const { s, incident } = await story();
      const path = `/incidents/${incident.id}/timeline`;
      expect((await req("GET", path, asToken(s.primary))).status).toBe(200);
      const outsider = await req("GET", path, asToken(s.outsider));
      expect(outsider.status).toBe(404);
      expect(outsider.body.error?.code).toBe("RESOURCE_NOT_FOUND");
      const guardian = await req("GET", path, asToken(await makeUser("GUARDIAN")));
      expect(guardian.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      expect((await req("GET", path, null)).status).toBe(401);
      expect((await req("GET", `/incidents/${randomUUID()}/timeline`, asToken(await makeUser("ADMIN")))).status).toBe(404);
      expect((await req("GET", `/incidents/not-a-uuid/timeline`, asToken(await makeUser("ADMIN")))).status).toBe(400);
      expect((await req("GET", path, asToken(await makeUser("ADMIN", otherAgencyId)))).status).toBe(404);
      expect((await req("GET", path, asToken(await makeUser("ADMIN", null)))).status).toBe(200);
    });

    it("진행 중인 사건은 종료·결과 줄이 없다", async () => {
      const s = await setup();
      const incident = await makeIncident(s);
      const res = await req("GET", `/incidents/${incident.id}/timeline`, asToken(await makeUser("ADMIN")));
      expect(res.body.data.map((r: TimelineEntry) => r.kind)).toEqual(["DETECTED"]);
    });
  });

  // ── 모의 119 접수 ───────────────────────────────────────────────────────
  describe("GET /emergency-calls (AD-061)", () => {
    it("119(모의)로 전환된 사건이 사유·접수 결과와 함께 나온다 (완료 조건 1)", async () => {
      const admin = await makeUser("ADMIN");
      const triggers = ["NO_RESPONSE", "PUSH_FAILED", "MANUAL", "HELP_REQUEST", "UNOBSERVED"] as const;
      const made: Array<{ callId: string; incidentId: string; trigger: string }> = [];
      for (const trigger of triggers) {
        const s = await setup();
        const incident = await makeIncident(s);
        const call = await makeCall(s, incident, { trigger });
        made.push({ callId: call.id, incidentId: incident.id, trigger });
      }
      const all = (await listAll("/emergency-calls", asToken(admin), 100)) as EmergencyCallListItem[];
      for (const m of made) {
        const row = all.find((c) => c.id === m.callId);
        expect(row, m.trigger).toBeTruthy();
        expect(EmergencyCallListItem.safeParse(row).success).toBe(true);
        expect(row).toMatchObject({ trigger: m.trigger, result: "ACCEPTED", acceptNo: "100200300400", failReason: null, recoveryNotifiedAt: null, incident: { id: m.incidentId, status: "ESCALATED_119" } });
      }
    });

    it("회복된 사건은 recoveryNotifiedAt이 있고, 접수 실패·접수 전은 결과로 구분된다 (완료 조건 5)", async () => {
      const admin = await makeUser("ADMIN");
      const s1 = await setup();
      const recoveredIncident = await makeIncident(s1, { status: "RECOVERY_PENDING" });
      const recovered = await makeCall(s1, recoveredIncident, { recoveryNotifiedAt: secondsAgo(10) });
      const s2 = await setup();
      const failed = await makeCall(s2, await makeIncident(s2), { result: "FAILED:HTTP_404", acceptedAt: null, acceptNo: null, retryCount: 2 });
      const s3 = await setup();
      const pending = await makeCall(s3, await makeIncident(s3), { result: null, sentAt: null, acceptedAt: null, acceptNo: null });

      const all = (await listAll("/emergency-calls", asToken(admin), 100)) as EmergencyCallListItem[];
      const stored = (await db.select().from(emergencyCalls).where(eq(emergencyCalls.id, recovered.id)))[0]!;
      expect(all.find((c) => c.id === recovered.id)).toMatchObject({ result: "ACCEPTED", recoveryNotifiedAt: stored.recoveryNotifiedAt!.toISOString(), incident: { status: "RECOVERY_PENDING" } });
      expect(all.find((c) => c.id === failed.id)).toMatchObject({ result: "FAILED", failReason: "HTTP_404", acceptedAt: null, acceptNo: null, retryCount: 2 });
      expect(all.find((c) => c.id === pending.id)).toMatchObject({ result: "PENDING", failReason: null, sentAt: null });
    });

    it("관리자가 아닌 계정은 403이고 토큰이 없으면 401이다 (완료 조건 4)", async () => {
      const s = await setup();
      const call = await makeCall(s, await makeIncident(s));
      for (const user of [s.primary, await makeUser("SOCIAL_WORKER"), await makeUser("GUARDIAN")]) {
        for (const path of ["/emergency-calls", `/emergency-calls/${call.id}`]) {
          const res = await req("GET", path, asToken(user));
          expect(res.status, `${user.role} ${path}`).toBe(403);
          expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
          expect(res.raw).not.toContain(ADDRESS_PLAIN);
        }
      }
      expect((await req("GET", "/emergency-calls", null)).status).toBe(401);
      expect((await req("GET", `/emergency-calls/${call.id}`, null)).status).toBe(401);
    });

    it("목록은 최신순이고 커서로 이어 받아도 겹치거나 빠지지 않으며, 신고 내용(주소)이 없고 감사 로그를 남기지 않는다", async () => {
      const admin = await makeUser("ADMIN", otherAgencyId);
      const made: string[] = [];
      const incidentIds: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const s = await setup(otherAgencyId);
        const incident = await makeIncident(s);
        incidentIds.push(incident.id);
        made.push((await makeCall(s, incident, { createdAt: secondsAgo(100 - i) })).id);
      }
      const mineBefore = (await listAll("/emergency-calls", asToken(admin), 100)).map((c) => c.id);
      const paged = (await listAll("/emergency-calls", asToken(admin), 2)).map((c) => c.id);
      expect(paged).toEqual(mineBefore);
      expect(new Set(paged).size).toBe(paged.length);
      // 가장 나중에 만든 접수가 맨 앞입니다.
      expect(paged.filter((id) => made.includes(id))).toEqual([...made].reverse());

      const res = await req("GET", "/emergency-calls?limit=100", asToken(admin));
      expect(res.raw).not.toContain(ADDRESS_PLAIN);
      expect(res.raw).not.toContain("payload");
      for (const id of incidentIds) expect(await auditRows(id)).toHaveLength(0);

      // `incidentId`로 한 사건의 접수만 고릅니다(Discord 메시지의 링크).
      const one = await req("GET", `/emergency-calls?incidentId=${incidentIds[0]}`, asToken(admin));
      expect(one.body.data.map((c: { id: string }) => c.id)).toEqual([made[0]]);
      expect((await req("GET", "/emergency-calls?limit=101", asToken(admin))).status).toBe(400);
      expect((await req("GET", "/emergency-calls?cursor=broken", asToken(admin))).status).toBe(400);
    });

    it("기관이 있는 관리자는 다른 기관의 접수를 목록에서도 한 건 조회에서도 보지 못한다", async () => {
      const s = await setup(otherAgencyId);
      const call = await makeCall(s, await makeIncident(s));
      const admin = await makeUser("ADMIN");
      expect((await listAll("/emergency-calls", asToken(admin), 100)).map((c) => c.id)).not.toContain(call.id);
      const res = await req("GET", `/emergency-calls/${call.id}`, asToken(admin));
      expect(res.status).toBe(404);
      expect(res.raw).not.toContain(ADDRESS_PLAIN);
    });
  });

  describe("GET /emergency-calls/{emergencyCallId} (신고 내용)", () => {
    it("신고 내용(이름, 주소, 나이·성별, 감지 시각, 상황)을 주고, 조회마다 감사 로그가 한 줄씩 남는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s);
      const call = await makeCall(s, incident);
      const admin = await makeUser("ADMIN");
      const res = await req("GET", `/emergency-calls/${call.id}`, asToken(admin));
      expect(res.status, res.raw).toBe(200);
      expect(EmergencyCallDetail.safeParse(res.body.data).success).toBe(true);
      expect(res.body.data.isReportUnavailable).toBe(false);
      expect(res.body.data.report).toEqual({
        name: s.recipient.name,
        address: { region: s.recipient.addressRegion, detail: ADDRESS_PLAIN },
        age: 81,
        gender: "여",
        detectedAt: incident.detectedAt.toISOString(),
        situation: "낙상 감지, 무응답, 재확인 위험 지속",
      });
      expect(res.headers["cache-control"]).toBe("no-store");
      // 전화번호·건강정보는 신고 내용에 없습니다.
      expect(res.raw).not.toContain(PHONE_PLAIN);
      expect(res.raw).not.toContain("기저질환");

      await req("GET", `/emergency-calls/${call.id}`, asToken(admin));
      const rows = await auditRows(incident.id);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toMatchObject({ actorId: admin.id, result: "SUCCESS" });
      expect(rows[0]!.detail).toMatchObject({ scope: "EMERGENCY_CALL_REPORT", emergencyCallId: call.id });
      // 감사 로그와 서버 로그에 이름·주소가 없습니다.
      expect(JSON.stringify(rows)).not.toContain(ADDRESS_PLAIN);
      expect(JSON.stringify(rows)).not.toContain(s.recipient.name);
      expect(logLines.join("\n")).not.toContain(ADDRESS_PLAIN);
    });

    it("감사 로그를 저장하지 못하면 신고 내용을 내주지 않는다", async () => {
      const s = await setup();
      const call = await makeCall(s, await makeIncident(s));
      const broken: AuditLog = {
        record: async () => {
          throw new Error("audit down");
        },
        recordMany: async () => {
          throw new Error("audit down");
        },
      };
      const instance = await makeApp({ auditLog: broken });
      try {
        const res = await req("GET", `/emergency-calls/${call.id}`, asToken(await makeUser("ADMIN")), instance);
        expect(res.status).toBe(500);
        expect(res.raw).not.toContain(ADDRESS_PLAIN);
        expect(res.raw).not.toContain(s.recipient.addressRegion);
      } finally {
        await instance.close();
      }
    });

    it("신고 내용을 풀지 못하면 report가 null이고 접수 줄은 그대로 주며 감사 로그를 남기지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s);
      const otherKey = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
      const call = await makeCall(s, incident, {}, otherKey);
      const res = await req("GET", `/emergency-calls/${call.id}`, asToken(await makeUser("ADMIN")));
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toMatchObject({ id: call.id, trigger: "NO_RESPONSE", report: null, isReportUnavailable: true });
      expect(await auditRows(incident.id)).toHaveLength(0);
    });

    it("없는 접수는 404, ID 형식이 틀리면 400이다", async () => {
      const admin = await makeUser("ADMIN");
      expect((await req("GET", `/emergency-calls/${randomUUID()}`, asToken(admin))).status).toBe(404);
      expect((await req("GET", "/emergency-calls/not-a-uuid", asToken(admin))).status).toBe(400);
    });
  });

  // ── 발송 실패 이력 ──────────────────────────────────────────────────────
  describe("GET /notifications?status=FAILED (AD-062)", () => {
    it("푸시가 3회 실패한 알림이 사건·단계·수신자·실패 사유·재시도 횟수·DLQ 처리 결과와 함께 나온다 (완료 조건 2)", async () => {
      const s = await setup();
      const incident = await makeIncident(s);
      const failed = await makeNotification(incident.id, s.primary.id, { step: 1, status: "FAILED", retryCount: 3, failReason: "UNREGISTERED", dlqResult: "ADVANCED" });
      const failEvent = await addEvent(failed.id, "FAILED", 30);
      const okNote = await makeNotification(incident.id, s.secondary.id, { step: 2, status: "SENT" });
      const admin = await makeUser("ADMIN");
      const all = (await listAll("/notifications?status=FAILED", asToken(admin), 100)) as FailedNotificationListItem[];
      const row = all.find((n) => n.id === failed.id);
      expect(FailedNotificationListItem.safeParse(row).success).toBe(true);
      expect(row).toEqual({
        id: failed.id,
        failedAt: failEvent.occurredAt.toISOString(),
        type: "INCIDENT_STEP",
        channel: "EMERGENCY",
        incident: { id: incident.id, displayNo: incident.displayNo, isTest: false },
        step: 1,
        receiver: { id: s.primary.id, name: s.primary.name, role: "CARE_WORKER" },
        failReason: "UNREGISTERED",
        retryCount: 3,
        dlqResult: "ADVANCED",
      });
      // 실패하지 않은 알림은 나오지 않습니다.
      expect(all.map((n) => n.id)).not.toContain(okNote.id);
    });

    it("알림 제목·본문·전화번호·상세 주소·도착 보고 토큰이 응답에 없다", async () => {
      const s = await setup();
      const incident = await makeIncident(s);
      await makeNotification(incident.id, s.primary.id, { status: "FAILED", retryCount: 3, failReason: "문장으로 된 사유 010-1234-5678", ackTokenHash: "hash-secret-value" });
      const res = await req("GET", "/notifications?status=FAILED&limit=100", asToken(await makeUser("ADMIN")));
      expect(res.status).toBe(200);
      for (const secret of [TITLE_PLAIN, BODY_PLAIN, PHONE_PLAIN, ADDRESS_PLAIN, "hash-secret-value", "010-1234-5678"]) expect(res.raw).not.toContain(secret);
      // 코드 모양이 아닌 실패 사유는 그대로 내보내지 않습니다.
      expect(res.body.data.some((n: FailedNotificationListItem) => n.failReason === "UNKNOWN")).toBe(true);
    });

    it("실패 이력이 없는 실패 알림·사건 없는 알림·DLQ 처리 전도 나오고, 최신순 커서로 겹치거나 빠지지 않는다", async () => {
      const receiver = await makeUser("SOCIAL_WORKER", otherAgencyId);
      const admin = await makeUser("ADMIN", otherAgencyId);
      const made: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const note = await makeNotification(null, receiver.id, { type: "REPORT_PENDING", channel: "GENERAL", step: null, status: "FAILED", retryCount: 3 });
        await addEvent(note.id, "FAILED", 100 - i);
        made.push(note.id);
      }
      const noEvent = await makeNotification(null, receiver.id, { type: "REPORT_PENDING", channel: "GENERAL", step: null, status: "FAILED" });
      const all = (await listAll("/notifications?status=FAILED", asToken(admin), 100)) as FailedNotificationListItem[];
      const paged = (await listAll("/notifications?status=FAILED", asToken(admin), 2)).map((n) => n.id);
      expect(paged).toEqual(all.map((n) => n.id));
      expect(new Set(paged).size).toBe(paged.length);
      expect(paged.filter((id) => made.includes(id))).toEqual([...made].reverse());
      expect(all.find((n) => n.id === noEvent.id)).toMatchObject({ incident: null, step: null, dlqResult: null, failReason: null, receiver: { id: receiver.id } });
      // 다른 기관의 관리자에게는 보이지 않고, 기관이 없는 관리자에게는 보입니다.
      expect((await listAll("/notifications?status=FAILED", asToken(await makeUser("ADMIN")), 100)).map((n) => n.id)).not.toContain(noEvent.id);
      expect((await listAll("/notifications?status=FAILED", asToken(await makeUser("ADMIN", null)), 100)).map((n) => n.id)).toContain(noEvent.id);
    });

    it("관리자가 아닌 계정은 403, 토큰이 없으면 401, FAILED가 아닌 status는 400이다, status가 없으면 알림함이라 관리자는 403이다", async () => {
      const admin = await makeUser("ADMIN");
      for (const role of ["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN"] as const) {
        const res = await req("GET", "/notifications?status=FAILED", asToken(await makeUser(role)));
        expect(res.status, role).toBe(403);
        expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      }
      expect((await req("GET", "/notifications?status=FAILED", null)).status).toBe(401);
      expect((await req("GET", "/notifications", asToken(admin))).status).toBe(403);
      expect((await req("GET", "/notifications?status=SENT", asToken(admin))).status).toBe(400);
      expect((await req("GET", "/notifications?status=FAILED&cursor=broken", asToken(admin))).status).toBe(400);
    });

    it("목록을 불러도 알림 행이 바뀌지 않는다", async () => {
      const s = await setup();
      const note = await makeNotification((await makeIncident(s)).id, s.primary.id, { status: "FAILED", retryCount: 3 });
      const read = async () => (await db.select().from(notifications).where(eq(notifications.id, note.id)))[0]!;
      const before = await read();
      await req("GET", "/notifications?status=FAILED", asToken(await makeUser("ADMIN")));
      expect(await read()).toEqual(before);
    });
  });
});

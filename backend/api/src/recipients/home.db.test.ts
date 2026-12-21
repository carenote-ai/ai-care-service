import { randomBytes, randomUUID } from "node:crypto";
import { DashboardItem, DashboardSummary, HomeSummary } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig, type Logger } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";

// 이슈 #289: 시연 첫 화면(`CW-010`)이 읽는 `GET /recipients?view=dashboard`와 `GET /users/me/summary`를 실제 PostgreSQL로 확인합니다.
// `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md). 사람·주소·전화번호는 모두 가상 값입니다.
// 값은 표에서 계산한 것만 확인하고, 아직 기능이 없는 필드(`VISIT_FLAG` 배지 등)가 빈 값인지도 확인합니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const ADDRESS_PLAIN = "가상아파트 비밀동 999호";
const PHONE_PLAIN = "010-9999-8888";
const HEALTH_PLAIN = "가상 기저질환 메모";
const CONTACT_PLAIN = "가상비상연락인";

const { agencies, devices, documents, incidents, notifications, pushTokens, recipientAssignments, recipients, refreshTokens, reports, users, visitLogs } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
  meta?: { nextCursor?: string | null; traceId: string; summary?: unknown };
}

describe.skipIf(!TEST_DB_URL)("시연용 홈: 대상자 대시보드와 홈 요약 (#289)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let adminToken: string;
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
  const offlineSec = config.device.offline_threshold_sec;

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
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
    const logger: Logger = createLogger({ service: "test", level: "debug", write: () => undefined });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      auth: { db, config, jwtSecret: SECRET, webOrigins: [], secureCookie: true, logger },
      recipients: {
        db,
        config,
        jwtSecret: SECRET,
        cipher,
        outbox: createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger }),
      },
    });
    adminToken = tokenOf((await makeUser("ADMIN", { agencyId: null })).id, "ADMIN");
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

  async function makeUser(role: Role, overrides: Partial<typeof users.$inferInsert> = {}) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: `가상${role}${randomBytes(2).toString("hex")}`,
        phoneEnc: await cipher.encrypt("phone", "010-0000-0000"),
        role,
        status: "ACTIVE",
        agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
        ...overrides,
      })
      .returning();
    return row!;
  }

  async function get(url: string, token: string | null) {
    const res = await app.inject({ method: "GET", url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body };
  }

  let seq = 0;
  /** 대상자를 표에 직접 넣습니다. 상세 주소·전화번호·비상연락망·건강정보는 암호문으로만 들어갑니다. */
  async function makeRecipient(overrides: Partial<typeof recipients.$inferInsert> = {}) {
    seq += 1;
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-T${String(seq).padStart(5, "0")}`,
        name: `가상대상자${seq}`,
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: await cipher.encrypt("address", ADDRESS_PLAIN),
        phoneEnc: await cipher.encrypt("phone", PHONE_PLAIN),
        agencyId,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", JSON.stringify([{ name: CONTACT_PLAIN, relationship: "자녀", phone: "010-7777-6666" }])),
        healthNotesEnc: await cipher.encrypt("health", HEALTH_PLAIN),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
        ...overrides,
      })
      .returning();
    return row!;
  }

  const assign = (recipientId: string, userId: string, alertPriority: 1 | 2 | null = null) =>
    db.insert(recipientAssignments).values({ recipientId, userId, alertPriority });

  /** 대상자 하나와 그 대상자를 맡은 생활지원사 */
  async function careWorkerWith(overrides: Partial<typeof recipients.$inferInsert> = {}) {
    const worker = await makeUser("CARE_WORKER");
    const recipient = await makeRecipient(overrides);
    await assign(recipient.id, worker.id, 1);
    return { worker, recipient, token: tokenOf(worker.id, "CARE_WORKER") };
  }

  const addIncident = (recipientId: string, overrides: Partial<typeof incidents.$inferInsert> = {}) =>
    db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261207-${randomBytes(4).toString("hex")}`,
        recipientId,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: true,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: sql`now() - interval '1 minute'` as unknown as Date,
        receivedAt: new Date(),
        currentStep: 1,
        timerPhase: "READ",
        ...overrides,
      })
      .returning()
      .then(([row]) => row!);

  const addDevice = (recipientId: string, overrides: Partial<typeof devices.$inferInsert> = {}) =>
    db
      .insert(devices)
      .values({
        recipientId,
        location: "LIVING_ROOM",
        label: "거실",
        status: "ACTIVE",
        tokenId: randomUUID(),
        appVersion: "0.1.0",
        lastHeartbeatAt: sql`now() - interval '10 seconds'` as unknown as Date,
        ...overrides,
      })
      .returning()
      .then(([row]) => row!);

  /** 한국 시간 기준 오늘(`offsetDays`일 전) 날짜 */
  const kstDate = async (offsetDays = 0) => {
    const result = await db.execute<{ d: string }>(sql`select ((now() at time zone 'Asia/Seoul')::date - ${offsetDays}::int)::text as d`);
    return result.rows[0]!.d;
  };

  const addVisitLog = async (recipientId: string, careWorkerId: string, overrides: Partial<typeof visitLogs.$inferInsert> = {}) =>
    db
      .insert(visitLogs)
      .values({
        recipientId,
        careWorkerId,
        schemaVersion: "v1",
        status: "CONFIRMED",
        source: "FORM",
        visitDate: await kstDate(),
        ...overrides,
      })
      .returning()
      .then(([row]) => row!);

  // ══ GET /recipients?view=dashboard ═══════════════════════════════════════
  describe("GET /recipients?view=dashboard", () => {
    it("view가 없으면 기존 목록 응답 그대로이고 대시보드 필드가 없다", async () => {
      const { recipient, token } = await careWorkerWith();
      const res = await get("/recipients", token);
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0]).toMatchObject({ id: recipient.id, recipientCode: recipient.recipientCode, status: "ACTIVE" });
      expect(res.body.data[0]).not.toHaveProperty("level");
      expect(res.body.data[0]).not.toHaveProperty("activeIncident");
    });

    it("배정된 대상자만 contracts DashboardItem 모양으로 돌려준다", async () => {
      const { recipient, token, worker } = await careWorkerWith();
      await makeRecipient(); // 배정되지 않은 대상자
      const other = await careWorkerWith(); // 다른 담당자의 대상자
      const res = await get("/recipients?view=dashboard", token);
      expect(res.status, res.raw).toBe(200);
      const items = DashboardItem.array().parse(res.body.data);
      expect(items.map((item) => item.id)).toEqual([recipient.id]);
      expect(items.map((item) => item.id)).not.toContain(other.recipient.id);
      expect(items[0]).toMatchObject({
        id: recipient.id,
        name: recipient.name,
        level: "NORMAL",
        badges: [],
        lastMotionAt: null,
        hasVisitLogToday: false,
        devices: { total: 0, offline: 0, tooDark: 0 },
        activeIncident: null,
      });
      expect(res.body.meta?.nextCursor).toBeNull();
      expect(res.body.meta?.traceId).toBeTruthy();
      expect(worker.id).toBeTruthy();
    });

    it("진행 중인 낙상 사건이 있으면 위험이고 activeIncident와 INCIDENT_ACTIVE가 사건 표의 값이다", async () => {
      const { recipient, token } = await careWorkerWith();
      const incident = await addIncident(recipient.id, { status: "NOTIFYING_2ND", timerPhase: "ACTION" });
      const [item] = DashboardItem.array().parse((await get("/recipients?view=dashboard", token)).body.data);
      expect(item).toMatchObject({
        level: "DANGER",
        badges: ["INCIDENT_ACTIVE"],
        activeIncident: { id: incident.id, type: "FALL", status: "NOTIFYING_2ND", nextPhase: "ACTION" },
      });
    });

    it("끝난 사건(RESOLVED·DISMISSED)은 진행 중 사건이 아니다", async () => {
      const { recipient, token } = await careWorkerWith();
      await addIncident(recipient.id, { status: "RESOLVED", timerPhase: null });
      await addIncident(recipient.id, { status: "DISMISSED", timerPhase: null });
      const [item] = DashboardItem.array().parse((await get("/recipients?view=dashboard", token)).body.data);
      expect(item).toMatchObject({ level: "NORMAL", badges: [], activeIncident: null });
    });

    it("회복 확인 대기·119 전환·상태를 볼 수 없음·누움 확인 요청이 각자의 배지와 색이다", async () => {
      const recovery = await careWorkerWith();
      await addIncident(recovery.recipient.id, { status: "RECOVERY_PENDING", timerPhase: null });
      const escalated = await careWorkerWith();
      await addIncident(escalated.recipient.id, { status: "ESCALATED_119", timerPhase: "CALL_RETRY" });
      const unobserved = await careWorkerWith();
      await addIncident(unobserved.recipient.id, { status: "NOTIFYING_2ND", timerPhase: "UNOBSERVED" });
      const lying = await careWorkerWith();
      await addIncident(lying.recipient.id, { type: "LYING_LONG", escalationMode: "CONFIRM_ONLY" });
      const pick = async (who: { token: string }) => DashboardItem.array().parse((await get("/recipients?view=dashboard", who.token)).body.data)[0]!;
      expect(await pick(recovery)).toMatchObject({ level: "DANGER", badges: ["RECOVERY_PENDING"] });
      expect(await pick(escalated)).toMatchObject({ level: "DANGER", badges: ["ESCALATED_119"], activeIncident: { nextPhase: "CALL_RETRY" } });
      expect(await pick(unobserved)).toMatchObject({ level: "DANGER", badges: ["INCIDENT_UNOBSERVED"] });
      expect(await pick(lying)).toMatchObject({ level: "CAUTION", badges: ["LYING_CHECK"], activeIncident: { type: "LYING_LONG" } });
    });

    it("기기 수·끊김·너무 어두움·최근 활동 시각은 기기 표에서 계산한다(끊김 기준은 설정값)", async () => {
      const { recipient, token } = await careWorkerWith();
      await addDevice(recipient.id, { lastMotionAt: sql`now() - interval '5 minutes'` as unknown as Date });
      const newest = await addDevice(recipient.id, { location: "BEDROOM", label: "안방", isTooDark: true, lastMotionAt: sql`now() - interval '1 minute'` as unknown as Date });
      await addDevice(recipient.id, {
        location: "KITCHEN",
        label: "주방",
        lastHeartbeatAt: sql`now() - make_interval(secs => ${offlineSec + 60}::int)` as unknown as Date,
        lastMotionAt: sql`now() - interval '2 hours'` as unknown as Date,
      });
      await addDevice(recipient.id, { location: "OTHER", label: "욕실", lastHeartbeatAt: null }); // 첫 heartbeat 전은 끊김
      await addDevice(recipient.id, { location: "ENTRANCE", label: "현관", status: "REVOKED", revokedAt: new Date(), lastHeartbeatAt: null }); // 폐기된 기기는 세지 않음
      const [item] = DashboardItem.array().parse((await get("/recipients?view=dashboard", token)).body.data);
      expect(item!.devices).toEqual({ total: 4, offline: 2, tooDark: 1 });
      expect(item!.level).toBe("CAUTION");
      expect(item!.badges).toEqual(["DEVICE_OFFLINE", "TOO_DARK"]);
      const [row] = await db.select({ lastMotionAt: devices.lastMotionAt }).from(devices).where(sql`${devices.id} = ${newest.id}`);
      expect(new Date(item!.lastMotionAt!).getTime()).toBe(row!.lastMotionAt!.getTime());
    });

    it("hasVisitLogToday는 오늘(한국 시간) 확정한 안부확인 기록이 있을 때만 true다", async () => {
      const done = await careWorkerWith();
      await addVisitLog(done.recipient.id, done.worker.id);
      const draft = await careWorkerWith();
      await addVisitLog(draft.recipient.id, draft.worker.id, { status: "DRAFT" });
      const yesterday = await careWorkerWith();
      await addVisitLog(yesterday.recipient.id, yesterday.worker.id, { visitDate: await kstDate(1) });
      const cancelled = await careWorkerWith();
      await addVisitLog(cancelled.recipient.id, cancelled.worker.id, { status: "CANCELLED" });
      const flag = async (who: { token: string }) => DashboardItem.array().parse((await get("/recipients?view=dashboard", who.token)).body.data)[0]!.hasVisitLogToday;
      expect(await flag(done)).toBe(true);
      expect(await flag(draft)).toBe(false);
      expect(await flag(yesterday)).toBe(false);
      expect(await flag(cancelled)).toBe(false);
    });

    it("오늘 확정한 안부확인이 규칙 알림(위기 언급·미수신 2회 이상·음성 이상)이면 주의이고 VISIT_FLAG가 붙는다 (#161)", async () => {
      const crisis = await careWorkerWith();
      await addVisitLog(crisis.recipient.id, crisis.worker.id, { emotion: "CRISIS_MENTION" });
      const missed = await careWorkerWith();
      await addVisitLog(missed.recipient.id, missed.worker.id, { callResult: "MISSED", missedCallCount: 2 });
      const voice = await careWorkerWith();
      await addVisitLog(voice.recipient.id, voice.worker.id, { voiceAbnormality: "SLURRED" });
      const once = await careWorkerWith();
      await addVisitLog(once.recipient.id, once.worker.id, { callResult: "MISSED", missedCallCount: 1, emotion: "DEPRESSED_LONELY", voiceAbnormality: "NONE" });
      const yesterday = await careWorkerWith();
      await addVisitLog(yesterday.recipient.id, yesterday.worker.id, { emotion: "CRISIS_MENTION", visitDate: await kstDate(1) });
      const draft = await careWorkerWith();
      await addVisitLog(draft.recipient.id, draft.worker.id, { emotion: "CRISIS_MENTION", status: "DRAFT" });
      const itemOf = async (who: { token: string }) => DashboardItem.array().parse((await get("/recipients?view=dashboard", who.token)).body.data)[0]!;
      for (const who of [crisis, missed, voice]) {
        expect(await itemOf(who)).toMatchObject({ level: "CAUTION", badges: ["VISIT_FLAG"] });
      }
      for (const who of [once, yesterday, draft]) {
        expect(await itemOf(who)).toMatchObject({ level: "NORMAL", badges: [] });
      }
      // 대상자 상세(ST-040)의 색도 카드와 같습니다.
      expect((await get(`/recipients/${crisis.recipient.id}`, crisis.token)).body.data.level).toBe("CAUTION");
    });

    it("meta.summary는 쪽과 관계없이 배정된 대상자 전체의 진행 중 사건·누움 확인·검토 대기 보고서·끊긴 기기 수다 (#161)", async () => {
      const worker = await makeUser("SOCIAL_WORKER");
      const token = tokenOf(worker.id, "SOCIAL_WORKER");
      const a = await makeRecipient();
      const b = await makeRecipient();
      const c = await makeRecipient();
      for (const r of [a, b, c]) await assign(r.id, worker.id);
      await addIncident(a.id);
      await addIncident(b.id, { type: "HELP_REQUEST", status: "RECOVERY_PENDING", timerPhase: null });
      await addIncident(c.id, { type: "LYING_LONG" });
      await addIncident(c.id, { status: "RESOLVED", timerPhase: null });
      await addDevice(a.id, { lastHeartbeatAt: sql`now() - make_interval(secs => ${offlineSec + 60}::int)` as unknown as Date });
      await addDevice(b.id, { lastHeartbeatAt: null });
      await addDevice(c.id);
      await addDevice(c.id, { status: "REVOKED", lastHeartbeatAt: null });
      const report = { type: "DAILY" as const, reportDate: await kstDate(), isTest: false };
      await db.insert(reports).values([
        { ...report, recipientId: a.id, status: "PENDING_REVIEW" },
        { ...report, recipientId: b.id, status: "PENDING_REVIEW" },
        { ...report, recipientId: c.id, status: "REJECTED" },
      ]);
      // 남의 대상자와 운영 중이 아닌 대상자는 세지 않습니다.
      const other = await makeRecipient();
      await addIncident(other.id);
      await addDevice(other.id, { lastHeartbeatAt: null });
      const preparing = await makeRecipient({ status: "PREPARING" });
      await assign(preparing.id, worker.id);
      await addIncident(preparing.id);

      const expected = { activeIncidents: 2, lyingChecks: 1, pendingReports: 2, offlineDevices: 2 };
      const first = await get("/recipients?view=dashboard&limit=1", token);
      expect(first.status).toBe(200);
      expect(first.body.data).toHaveLength(1);
      expect(DashboardSummary.parse(first.body.meta?.summary)).toEqual(expected);
      expect(first.body.meta?.nextCursor).toEqual(expect.any(String));
      const second = await get(`/recipients?view=dashboard&limit=1&cursor=${encodeURIComponent(first.body.meta!.nextCursor!)}`, token);
      expect(DashboardSummary.parse(second.body.meta?.summary)).toEqual(expected);
    });

    it("운영 중(ACTIVE)이 아닌 대상자는 기본으로 빠지고 status로 고르면 나온다", async () => {
      const { worker, token } = await careWorkerWith();
      const preparing = await makeRecipient({ status: "PREPARING" });
      await assign(preparing.id, worker.id);
      expect(DashboardItem.array().parse((await get("/recipients?view=dashboard", token)).body.data)).toHaveLength(1);
      const only = DashboardItem.array().parse((await get("/recipients?view=dashboard&status=PREPARING", token)).body.data);
      expect(only.map((item) => item.id)).toEqual([preparing.id]);
    });

    it("커서와 limit로 대상자 번호 순으로 나눠 준다", async () => {
      const worker = await makeUser("CARE_WORKER");
      const token = tokenOf(worker.id, "CARE_WORKER");
      const made = [await makeRecipient(), await makeRecipient(), await makeRecipient()];
      for (const row of made) {
        await assign(row.id, worker.id);
      }
      const first = await get("/recipients?view=dashboard&limit=2", token);
      expect(first.body.data.map((item: { id: string }) => item.id)).toEqual([made[0]!.id, made[1]!.id]);
      expect(first.body.meta?.nextCursor).toBeTruthy();
      const second = await get(`/recipients?view=dashboard&limit=2&cursor=${encodeURIComponent(first.body.meta!.nextCursor!)}`, token);
      expect(second.body.data.map((item: { id: string }) => item.id)).toEqual([made[2]!.id]);
      expect(second.body.meta?.nextCursor).toBeNull();
    });

    it("관리자는 모든 운영 중 대상자를 본다", async () => {
      const one = await careWorkerWith();
      const two = await careWorkerWith();
      const ids = DashboardItem.array()
        .parse((await get("/recipients?view=dashboard&limit=100", adminToken)).body.data)
        .map((item) => item.id);
      expect(ids).toEqual(expect.arrayContaining([one.recipient.id, two.recipient.id]));
    });

    it("보호자와 로그인하지 않은 요청은 거절한다", async () => {
      const guardian = await makeUser("GUARDIAN");
      expect((await get("/recipients?view=dashboard", tokenOf(guardian.id, "GUARDIAN"))).status).toBe(403);
      expect((await get("/recipients?view=dashboard", null)).status).toBe(401);
    });

    it("모르는 view 값은 400이다", async () => {
      const { token } = await careWorkerWith();
      expect((await get("/recipients?view=unknown", token)).status).toBe(400);
    });

    it("상세 주소·전화번호·비상연락망·건강정보는 응답에 없고 허용한 필드만 있다", async () => {
      const { recipient, token } = await careWorkerWith();
      await addIncident(recipient.id);
      await addDevice(recipient.id);
      for (const who of [token, adminToken]) {
        const res = await get("/recipients?view=dashboard&limit=100", who);
        expect(res.status).toBe(200);
        for (const plain of [ADDRESS_PLAIN, PHONE_PLAIN, HEALTH_PLAIN, CONTACT_PLAIN, "addressDetail", "phone", "healthNotes", "emergencyContacts", "livingNotes", "birthDate"]) {
          expect(res.raw, plain).not.toContain(plain);
        }
        for (const item of res.body.data as Array<Record<string, unknown>>) {
          expect(Object.keys(item).sort()).toEqual(["activeIncident", "badges", "devices", "hasVisitLogToday", "id", "lastMotionAt", "level", "name"]);
          expect(Object.keys(item.devices as object).sort()).toEqual(["offline", "tooDark", "total"]);
        }
      }
    });
  });

  // ══ GET /users/me/summary ════════════════════════════════════════════════
  describe("GET /users/me/summary", () => {
    const summaryOf = async (token: string) => {
      const res = await get("/users/me/summary", token);
      expect(res.status, res.raw).toBe(200);
      return HomeSummary.parse(res.body.data);
    };

    it("배정도 알림도 없는 생활지원사는 모두 0이고 수신 불가다", async () => {
      const worker = await makeUser("CARE_WORKER");
      expect(await summaryOf(tokenOf(worker.id, "CARE_WORKER"))).toMatchObject({
        activeIncidents: 0,
        supplementRequests: 0,
        pendingExtractions: 0,
        pendingReports: 0,
        unreadNotifications: 0,
        isPushReachable: false,
      });
    });

    it("로그인하지 않으면 401이고 응답에 traceId가 있다", async () => {
      expect((await get("/users/me/summary", null)).status).toBe(401);
      const worker = await makeUser("CARE_WORKER");
      const res = await get("/users/me/summary", tokenOf(worker.id, "CARE_WORKER"));
      expect(res.body.meta?.traceId).toBeTruthy();
      expect(Object.keys(res.body.data).sort()).toEqual(["activeIncidents", "isPushReachable", "pendingExtractions", "pendingReports", "supplementRequests", "unreadNotifications"]);
    });

    it("isPushReachable은 로그인이 살아 있고 알림·긴급 채널이 켜진 푸시 토큰이 있을 때만 true다(#90의 함수)", async () => {
      const worker = await makeUser("CARE_WORKER");
      const token = tokenOf(worker.id, "CARE_WORKER");
      await db.insert(pushTokens).values({ userId: worker.id, fcmToken: randomBytes(16).toString("hex"), platform: "ANDROID", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
      expect((await summaryOf(token)).isPushReachable).toBe(false); // 로그인 세션 없음
      await db.insert(refreshTokens).values({ userId: worker.id, tokenHash: randomBytes(16).toString("hex"), expiresAt: sql`now() + interval '1 day'` });
      expect((await summaryOf(token)).isPushReachable).toBe(true);
      await db.update(pushTokens).set({ isEmergencyChannelEnabled: false }).where(sql`${pushTokens.userId} = ${worker.id}`);
      expect((await summaryOf(token)).isPushReachable).toBe(false);
    });

    it("activeIncidents는 내게 배정된 대상자의 진행 중 사건만 센다(끝난 사건·누움 확인 요청·남의 대상자는 뺀다)", async () => {
      const { worker, recipient, token } = await careWorkerWith();
      await addIncident(recipient.id, { status: "ESCALATED_119", timerPhase: null });
      await addIncident(recipient.id, { status: "RECOVERY_PENDING", timerPhase: null });
      await addIncident(recipient.id, { status: "NOTIFYING_2ND" });
      await addIncident(recipient.id, { status: "RESOLVED", timerPhase: null });
      await addIncident(recipient.id, { status: "DISMISSED", timerPhase: null });
      const second = await makeRecipient();
      await assign(second.id, worker.id);
      await addIncident(second.id, { type: "LYING_LONG", escalationMode: "CONFIRM_ONLY" });
      const stranger = await makeRecipient();
      await addIncident(stranger.id);
      expect((await summaryOf(token)).activeIncidents).toBe(3);
    });

    it("supplementRequests는 반려된 일일 보고서 중 내가 그날 안부확인을 입력했거나 입력한 사람이 없는 것만 센다", async () => {
      const { worker, recipient, token } = await careWorkerWith();
      const colleague = await makeUser("CARE_WORKER");
      await assign(recipient.id, colleague.id);
      const mkReport = async (recipientId: string, reportDate: string, status: (typeof reports.$inferInsert)["status"]) =>
        db.insert(reports).values({ type: "DAILY", recipientId, reportDate, status, isTest: false });
      const d0 = await kstDate(0);
      const d1 = await kstDate(1);
      const d2 = await kstDate(2);
      const d3 = await kstDate(3);
      await addVisitLog(recipient.id, worker.id, { visitDate: d0 });
      await addVisitLog(recipient.id, colleague.id, { visitDate: d1 });
      await addVisitLog(recipient.id, worker.id, { visitDate: d3 });
      await mkReport(recipient.id, d0, "REJECTED"); // 내가 입력함 → 센다
      await mkReport(recipient.id, d1, "REJECTED"); // 동료가 입력함 → 안 센다
      await mkReport(recipient.id, d2, "REJECTED"); // 입력한 사람 없음 → 배정된 전원 → 센다
      await mkReport(recipient.id, d3, "APPROVED"); // 반려가 아님 → 안 센다
      const stranger = await makeRecipient();
      await mkReport(stranger.id, d0, "REJECTED"); // 배정되지 않음 → 안 센다
      expect((await summaryOf(token)).supplementRequests).toBe(2);
      expect((await summaryOf(tokenOf(colleague.id, "CARE_WORKER"))).supplementRequests).toBe(2); // d1, d2
    });

    it("pendingExtractions는 내가 올린 PDF 중 추출이 끝나고 아직 확정하지 않은 기록만 센다", async () => {
      const { worker, recipient, token } = await careWorkerWith();
      const mkDoc = async (status: (typeof documents.$inferInsert)["status"], uploadedBy = worker.id) => {
        const [row] = await db.insert(documents).values({ recipientId: recipient.id, uploadedBy, storageKey: `docs/${randomUUID()}.pdf`, fileSize: 1000, status }).returning();
        return row!;
      };
      const pending = await mkDoc("EXTRACTED");
      await addVisitLog(recipient.id, worker.id, { status: "DRAFT", source: "PDF", documentId: pending.id });
      const confirmed = await mkDoc("EXTRACTED");
      await addVisitLog(recipient.id, worker.id, { status: "CONFIRMED", source: "PDF", documentId: confirmed.id });
      const failed = await mkDoc("FAILED");
      await addVisitLog(recipient.id, worker.id, { status: "DRAFT", source: "PDF", documentId: failed.id });
      await mkDoc("EXTRACTING");
      const colleague = await makeUser("CARE_WORKER");
      await assign(recipient.id, colleague.id);
      const theirs = await mkDoc("EXTRACTED", colleague.id);
      await addVisitLog(recipient.id, colleague.id, { status: "DRAFT", source: "PDF", documentId: theirs.id });
      expect((await summaryOf(token)).pendingExtractions).toBe(1);
    });

    it("pendingReports는 사회복지사에게만 배정된 대상자의 검토 대기 보고서 수다", async () => {
      const recipient = await makeRecipient();
      const social = await makeUser("SOCIAL_WORKER");
      const worker = await makeUser("CARE_WORKER");
      await assign(recipient.id, social.id);
      await assign(recipient.id, worker.id);
      const stranger = await makeRecipient();
      const d = [await kstDate(0), await kstDate(1), await kstDate(2)];
      await db.insert(reports).values([
        { type: "DAILY", recipientId: recipient.id, reportDate: d[0]!, status: "PENDING_REVIEW", isTest: false },
        { type: "DAILY", recipientId: recipient.id, reportDate: d[1]!, status: "PENDING_REVIEW", isTest: false },
        { type: "DAILY", recipientId: recipient.id, reportDate: d[2]!, status: "APPROVED", isTest: false },
        { type: "DAILY", recipientId: stranger.id, reportDate: d[0]!, status: "PENDING_REVIEW", isTest: false },
      ]);
      expect((await summaryOf(tokenOf(social.id, "SOCIAL_WORKER"))).pendingReports).toBe(2);
      expect((await summaryOf(tokenOf(worker.id, "CARE_WORKER"))).pendingReports).toBe(0);
    });

    it("unreadNotifications는 내게 온 알림 중 아직 열지 않은 것(QUEUED·SENT·DELIVERED)을 세고 실패(FAILED)는 세지 않는다(이슈 1057)", async () => {
      const worker = await makeUser("CARE_WORKER");
      const other = await makeUser("CARE_WORKER");
      const mk = (userId: string, status: (typeof notifications.$inferInsert)["status"]) =>
        db.insert(notifications).values({ userId, type: "REPORT_REJECTED", channel: "GENERAL", status, title: "제목", body: "본문" });
      await mk(worker.id, "SENT");
      await mk(worker.id, "DELIVERED");
      await mk(worker.id, "READ");
      await mk(worker.id, "ACTED");
      await mk(worker.id, "QUEUED");
      await mk(worker.id, "FAILED");
      await mk(other.id, "DELIVERED");
      expect((await summaryOf(tokenOf(worker.id, "CARE_WORKER"))).unreadNotifications).toBe(3);
    });

    it("보호자는 배정 기반 건수가 0이고 남의 대상자 정보가 섞이지 않는다", async () => {
      const { recipient } = await careWorkerWith();
      await addIncident(recipient.id);
      const guardian = await makeUser("GUARDIAN");
      expect(await summaryOf(tokenOf(guardian.id, "GUARDIAN"))).toMatchObject({ activeIncidents: 0, supplementRequests: 0, pendingExtractions: 0, pendingReports: 0 });
    });

    it("응답에 상세 주소·전화번호·건강정보나 대상자 이름이 없다", async () => {
      const { recipient, token } = await careWorkerWith();
      await addIncident(recipient.id);
      const res = await get("/users/me/summary", token);
      for (const plain of [ADDRESS_PLAIN, PHONE_PLAIN, HEALTH_PLAIN, CONTACT_PLAIN, recipient.name, "addressDetail", "phone"]) {
        expect(res.raw, plain).not.toContain(plain);
      }
    });
  });
});

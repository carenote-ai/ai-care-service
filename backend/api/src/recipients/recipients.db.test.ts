import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig, type Logger } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";
import { createAccountService } from "../users/account.service.js";
import { assertCanSuspend } from "../users/users.service.js";

// 이슈 #90 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 푸시 토큰·알림 설정(#97), 기기·heartbeat(#94)는 아직 없어 표에 행을 직접 넣어 만듭니다. 시간·횟수의 기준은 설정 파일에서 읽습니다.
// 사람·주소·전화번호는 모두 가상 값이고, 로그와 감사 로그에 남지 않는지도 이 값으로 확인합니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const ADDRESS_PLAIN = "가상아파트 비밀동 999호";
const PHONE_PLAIN = "010-9999-8888";
const HEALTH_PLAIN = "가상 기저질환 메모";

const { activityBatches, agencies, auditLogs, deviceHeartbeats, devices, guardians, incidents, notifications, outboxMessages, pushTokens, recipientAssignments, recipients, refreshTokens, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
  meta?: { nextCursor?: string | null; traceId: string };
}

describe.skipIf(!TEST_DB_URL)("대상자 등록·수정·조회와 담당자 배정 (#90)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let otherAgencyId: string;
  let adminToken: string;
  let adminId: string;
  const logLines: string[] = [];
  /** 아웃박스가 SQS로 보낸 본문 */
  const sent: string[] = [];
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
    const [a, b] = await db
      .insert(agencies)
      .values([
        { sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" },
        { sido: "서울특별시", sigungu: "중구", name: "다른 기관", reportEmail: "other@example.test", phone: "02-000-0001" },
      ])
      .returning();
    agencyId = a!.id;
    otherAgencyId = b!.id;
    const logger: Logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      auth: { db, config, jwtSecret: SECRET, webOrigins: [], secureCookie: true, logger },
      recipients: {
        db,
        config,
        jwtSecret: SECRET,
        cipher,
        outbox: createOutbox({ db, sqs: { send: async (_queue, body) => void sent.push(body) }, config: config.outbox, logger }),
      },
    });
    const adminUser = await makeUser("ADMIN", { agencyId: null });
    adminId = adminUser.id;
    adminToken = tokenOf(adminUser.id, "ADMIN");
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
  const tokenOf = (userId: string, role: Role) =>
    issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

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

  /** 로그인이 살아 있고 알림이 켜져 있는 담당자(수신 가능) */
  async function reachableUser(role: "CARE_WORKER" | "SOCIAL_WORKER") {
    const user = await makeUser(role);
    await db.insert(refreshTokens).values({ userId: user.id, tokenHash: randomBytes(16).toString("hex"), expiresAt: sql`now() + interval '1 day'` });
    await db.insert(pushTokens).values({ userId: user.id, fcmToken: randomBytes(16).toString("hex"), platform: "ANDROID", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
    return user;
  }

  async function req(method: "GET" | "POST" | "PATCH" | "PUT", url: string, token: string | null, payload?: unknown) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: token ? { authorization: `Bearer ${token}` } : {},
      payload: payload as object | undefined,
    });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body };
  }

  const createBody = (overrides: Record<string, unknown> = {}) => ({
    name: "가상대상자",
    birthDate: "1945-03-02",
    gender: "여",
    addressRegion: "가상시 가상구 가상동",
    addressDetail: ADDRESS_PLAIN,
    phone: PHONE_PLAIN,
    agencyId,
    careGroup: "INTENSIVE",
    benefitType: "BASIC",
    serviceStartDate: "2026-12-01",
    emergencyContacts: [{ name: "가상보호자", relationship: "자녀", phone: "010-7777-6666" }],
    healthNotes: HEALTH_PLAIN,
    sleepStart: "22:00",
    sleepEnd: "06:00",
    ...overrides,
  });

  async function createRecipient(overrides: Record<string, unknown> = {}) {
    const res = await req("POST", "/recipients", adminToken, createBody(overrides));
    expect(res.status, res.raw).toBe(201);
    return res.body.data.id as string;
  }

  /** 1·2차와 사회복지사까지 배정된 대상자 */
  async function assignedRecipient(options: { reachable?: boolean } = {}) {
    const id = await createRecipient();
    const reachable = options.reachable ?? true;
    const make = reachable ? reachableUser : (role: "CARE_WORKER" | "SOCIAL_WORKER") => makeUser(role);
    const primary = await make("CARE_WORKER");
    const secondary = await make("CARE_WORKER");
    const social = await make("SOCIAL_WORKER");
    const put = await req("PUT", `/recipients/${id}/assignments`, adminToken, {
      assignments: [
        { userId: primary.id, alertPriority: 1 },
        { userId: secondary.id, alertPriority: 2 },
        { userId: social.id, alertPriority: null },
      ],
    });
    expect(put.status, put.raw).toBe(200);
    return { id, primary, secondary, social };
  }

  const onlineDevice = (recipientId: string, secondsAgo = 10) =>
    db
      .insert(devices)
      .values({
        recipientId,
        location: "BEDROOM",
        label: "안방",
        status: "ACTIVE",
        tokenId: randomUUID(),
        appVersion: "0.1.0",
        lastHeartbeatAt: sql`now() - make_interval(secs => ${secondsAgo}::int)`,
      })
      .returning();

  const consent = { collectionConsentedAt: "2026-12-01T09:00:00+09:00", healthConsentedAt: "2026-12-01T09:00:00+09:00" };

  const incidentFor = (recipientId: string, status: (typeof incidents.$inferInsert)["status"]) =>
    db.insert(incidents).values({
      displayNo: `FALL-20261207-${randomUUID().slice(0, 8)}`,
      recipientId,
      type: "FALL",
      status,
      escalationMode: "CHAIN",
      isTest: true,
      traceId: randomUUID(),
      sourceEventId: randomUUID(),
      detectedAt: new Date(),
      receivedAt: new Date(),
    });

  const auditOf = (action: string, targetId: string) =>
    db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.action, action), eq(auditLogs.targetId, targetId)));

  // ── 등록 (F-RCP-02) ──────────────────────────────────────────────────────
  describe("등록 POST /recipients", () => {
    it("필수 항목이 빠지면 400과 필드별 사유가 온다", async () => {
      const rest: Record<string, unknown> = { ...createBody() };
      delete rest.name;
      delete rest.addressDetail;
      const res = await req("POST", "/recipients", adminToken, rest);
      expect(res.status).toBe(400);
      expect(res.body.error?.code).toBe("VALIDATION_FAILED");
      const fields = (res.body.error?.details.fields as Array<{ field: string }>).map((f) => f.field);
      expect(fields).toEqual(expect.arrayContaining(["name", "addressDetail"]));
      expect(res.raw).not.toContain(PHONE_PLAIN);
    });

    it("등록하면 PREPARING이고 대상자 번호가 자동으로 생긴다", async () => {
      const res = await req("POST", "/recipients", adminToken, createBody());
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ status: "PREPARING", name: "가상대상자", addressDetail: ADDRESS_PLAIN, onlineDeviceCount: 0 });
      expect(res.body.data.recipientCode).toMatch(/^RC-[A-Z0-9]{6}$/);
      expect(res.body.data.sleepStart).toBe("22:00");
    });

    it("상세 주소·전화번호·비상연락망·기저질환은 DB에 암호화되어 저장된다", async () => {
      const id = await createRecipient();
      const [row] = await db.select().from(recipients).where(eq(recipients.id, id));
      for (const stored of [row!.addressDetailEnc, row!.phoneEnc!, row!.emergencyContactsEnc, row!.healthNotesEnc!]) {
        expect(stored.startsWith("local:v1:")).toBe(true);
        expect([ADDRESS_PLAIN, PHONE_PLAIN, "가상보호자", HEALTH_PLAIN].some((plain) => stored.includes(plain))).toBe(false);
      }
      expect(await cipher.decrypt("address", row!.addressDetailEnc)).toBe(ADDRESS_PLAIN);
      expect(await cipher.decrypt("phone", row!.phoneEnc!)).toBe(PHONE_PLAIN);
      expect(JSON.parse(await cipher.decrypt("contact", row!.emergencyContactsEnc))).toHaveLength(1);
      expect(await cipher.decrypt("health", row!.healthNotesEnc!)).toBe(HEALTH_PLAIN);
    });

    it("등록은 감사 로그에 남고 감사 로그에 개인정보가 없다", async () => {
      const id = await createRecipient();
      const rows = await auditOf("RECIPIENT_CREATED", id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorId: adminId, targetType: "RECIPIENT", result: "SUCCESS" });
      expect(JSON.stringify(rows[0]!.detail)).not.toContain(ADDRESS_PLAIN);
    });

    it("없는 기관이면 400이고 담당자는 등록할 수 없다(403)", async () => {
      const bad = await req("POST", "/recipients", adminToken, createBody({ agencyId: randomUUID() }));
      expect(bad.status).toBe(400);
      expect(bad.body.error?.details.fields).toEqual([{ field: "agencyId", reason: "not_found" }]);
      // 관리자는 소속 기관이 필수입니다(#485에서 계약은 선택 항목으로 바뀜).
      const missing = await req("POST", "/recipients", adminToken, createBody({ agencyId: undefined }));
      expect(missing.status).toBe(400);
      expect(missing.body.error?.details.fields).toEqual([{ field: "agencyId", reason: "required" }]);
      const worker = await makeUser("CARE_WORKER");
      const forbidden = await req("POST", "/recipients", tokenOf(worker.id, "CARE_WORKER"), createBody());
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    });

    it("구역(ROI)과 주민등록번호는 받지 않고 저장하지 않는다", async () => {
      const res = await req("POST", "/recipients", adminToken, createBody({ roi: [[0, 0]], rrn: "000000-0000000" }));
      expect(res.status).toBe(201);
      expect(Object.keys(res.body.data)).not.toEqual(expect.arrayContaining(["roi"]));
      expect(res.raw).not.toContain("000000-0000000");
    });
  });

  // ── 목록·상세 (F-RCP-02·03, 완료 조건 5) ───────────────────────────────────
  describe("목록 GET /recipients와 상세", () => {
    it("배정된 담당자의 목록에는 그 대상자가 보이고 배정이 빠진 담당자에게는 보이지 않는다", async () => {
      const { id, primary } = await assignedRecipient();
      const outsider = await makeUser("CARE_WORKER");
      const mine = await req("GET", "/recipients?limit=100", tokenOf(primary.id, "CARE_WORKER"));
      expect(mine.status).toBe(200);
      expect((mine.body.data as Array<{ id: string }>).map((r) => r.id)).toEqual([id]);
      const theirs = await req("GET", "/recipients", tokenOf(outsider.id, "CARE_WORKER"));
      expect(theirs.body.data).toEqual([]);

      // 배정이 빠지면 바로 보이지 않는다
      const others = await reachableUser("CARE_WORKER");
      const others2 = await reachableUser("CARE_WORKER");
      const social = (await req("GET", `/recipients/${id}/assignments`, adminToken)).body.data.find((a: { role: string }) => a.role === "SOCIAL_WORKER");
      const swap = await req("PUT", `/recipients/${id}/assignments`, adminToken, {
        assignments: [
          { userId: others.id, alertPriority: 1 },
          { userId: others2.id, alertPriority: 2 },
          { userId: social.userId, alertPriority: null },
        ],
      });
      expect(swap.status, swap.raw).toBe(200);
      expect((await req("GET", "/recipients", tokenOf(primary.id, "CARE_WORKER"))).body.data).toEqual([]);
      expect((await req("GET", `/recipients/${id}`, tokenOf(primary.id, "CARE_WORKER"))).status).toBe(404);
    });

    it("목록 응답에 상세 주소·전화번호·비상연락망·기저질환이 없다(담당자와 관리자 모두)", async () => {
      const { id, primary } = await assignedRecipient();
      for (const token of [tokenOf(primary.id, "CARE_WORKER"), adminToken]) {
        const res = await req("GET", "/recipients?limit=100", token);
        expect(res.status).toBe(200);
        const item = (res.body.data as Array<Record<string, unknown>>).find((r) => r.id === id)!;
        expect(Object.keys(item).sort()).toEqual(
          ["addressCheckRequiredAt", "addressRegion", "agencyId", "careGroup", "id", "name", "recipientCode", "serviceStartDate", "status"].sort(),
        );
        for (const plain of [ADDRESS_PLAIN, PHONE_PLAIN, HEALTH_PLAIN, "가상보호자"]) expect(res.raw).not.toContain(plain);
      }
    });

    it("커서로 다음 쪽을 받고 오프셋은 쓰지 않는다", async () => {
      const worker = await reachableUser("CARE_WORKER");
      const social = await reachableUser("SOCIAL_WORKER");
      const second = await reachableUser("CARE_WORKER");
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const id = await createRecipient();
        await req("PUT", `/recipients/${id}/assignments`, adminToken, {
          assignments: [
            { userId: worker.id, alertPriority: 1 },
            { userId: second.id, alertPriority: 2 },
            { userId: social.id, alertPriority: null },
          ],
        });
        ids.push(id);
      }
      const token = tokenOf(worker.id, "CARE_WORKER");
      const first = await req("GET", "/recipients?limit=2", token);
      expect(first.body.data).toHaveLength(2);
      expect(first.body.meta?.nextCursor).toBeTruthy();
      const next = await req("GET", `/recipients?limit=2&cursor=${first.body.meta!.nextCursor}`, token);
      expect(next.body.data).toHaveLength(1);
      expect(next.body.meta?.nextCursor).toBeNull();
      const seen = [...first.body.data, ...next.body.data].map((r: { id: string }) => r.id).sort();
      expect(seen).toEqual([...ids].sort());
      expect((await req("GET", "/recipients?cursor=!!!", token)).status).toBe(400);
      expect((await req("GET", "/recipients?limit=101", token)).status).toBe(400);
    });

    it("상태로 거를 수 있다", async () => {
      const { id } = await assignedRecipient();
      const preparing = await req("GET", "/recipients?status=PREPARING&limit=100", adminToken);
      expect((preparing.body.data as Array<{ id: string }>).some((r) => r.id === id)).toBe(true);
      const active = await req("GET", "/recipients?status=ACTIVE&limit=100", adminToken);
      expect((active.body.data as Array<{ id: string }>).some((r) => r.id === id)).toBe(false);
    });

    it("담당자 상세에는 전화번호는 있고 상세 주소·비상연락망·기저질환은 없다", async () => {
      const { id, primary } = await assignedRecipient();
      const res = await req("GET", `/recipients/${id}`, tokenOf(primary.id, "CARE_WORKER"));
      expect(res.status).toBe(200);
      expect(res.body.data.phone).toBe(PHONE_PLAIN);
      for (const key of ["addressDetail", "emergencyContacts", "healthNotes", "livingNotes"]) expect(res.body.data).not.toHaveProperty(key);
      for (const plain of [ADDRESS_PLAIN, HEALTH_PLAIN, "가상보호자"]) expect(res.raw).not.toContain(plain);
    });

    it("담당자 상세는 허용 목록 필드만 준다(생년월일·수급여부 없음, #120)", async () => {
      const { id, primary } = await assignedRecipient();
      const res = await req("GET", `/recipients/${id}`, tokenOf(primary.id, "CARE_WORKER"));
      expect(res.status, res.raw).toBe(200);
      expect(Object.keys(res.body.data).sort()).toEqual(
        ["activationMissing", "age", "assignees", "careGroup", "gender", "id", "level", "name", "phone", "recipientCode", "status"].sort(),
      );
      expect(res.body.data.assignees).toHaveLength(3);
    });

    it("연결된 보호자 상세는 담당자와 다른 허용 목록만 주고, 연결이 없으면 403이다(#120)", async () => {
      const { id } = await assignedRecipient();
      await db.update(recipients).set({ status: "ACTIVE" }).where(eq(recipients.id, id));
      const guardian = await makeUser("GUARDIAN", { agencyId: null });
      const token = tokenOf(guardian.id, "GUARDIAN");
      expect((await req("GET", `/recipients/${id}`, token)).status).toBe(404);
      await db.insert(guardians).values({ recipientId: id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
      const res = await req("GET", `/recipients/${id}`, token);
      expect(res.status, res.raw).toBe(200);
      expect(Object.keys(res.body.data).sort()).toEqual(
        ["activeIncident", "agency", "condition", "id", "lastReportDeliveredAt", "name", "phone"].sort(),
      );
      expect((await req("GET", `/recipients/${id}/activity`, token)).status).toBe(403);
    });

    it("활동 요약은 배정된 담당자에게 날짜별 자세 시간·카메라별 시간·시간대 값을 준다(#120)", async () => {
      const { id, primary } = await assignedRecipient();
      const [device] = await onlineDevice(id);
      const minute = { standingSec: 60, sittingSec: 0, lyingSec: 0, absentSec: 0, activityIndex: 0.5 };
      await db.insert(activityBatches).values({
        deviceId: device!.id,
        recipientId: id,
        hourStart: new Date("2026-12-10T09:00:00+09:00"),
        buckets: Array.from({ length: 60 }, () => minute),
        cancelledFallCandidates: 0,
      });
      // 9시대에만 30초마다 heartbeat가 있고, 그 앞뒤는 끊겼습니다.
      await db.update(devices).set({ createdAt: new Date("2026-12-01T00:00:00+09:00") }).where(eq(devices.id, device!.id));
      const nine = new Date("2026-12-10T09:00:00+09:00").getTime();
      await db.insert(deviceHeartbeats).values(
        Array.from({ length: 121 }, (_, i) => ({
          deviceId: device!.id,
          receivedAt: new Date(nine + i * 30_000),
          batteryPct: 80,
          isCharging: true,
          actualFps: 10,
          isCameraOk: true,
          isWsConnected: true,
          isTooDark: false,
        })),
      );
      const token = tokenOf(primary.id, "CARE_WORKER");
      const res = await req("GET", `/recipients/${id}/activity?date=2026-12-10`, token);
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data.postureMinutes).toEqual({ standing: 60, sitting: 0, lying: 0, absent: 0 });
      expect(res.body.data.cameras).toEqual([{ deviceId: device!.id, location: "BEDROOM", label: "안방", activeMinutes: 60 }]);
      expect(res.body.data.hourly[9]).toEqual({ hour: 9, activityIndex: 0.5, isDisconnected: false });
      expect(res.body.data.hourly[10]).toEqual({ hour: 10, activityIndex: null, isDisconnected: true });

      const other = await req("GET", `/recipients/${id}/activity?date=2026-12-09`, token);
      expect(other.body.data.postureMinutes.standing).toBe(0);
      expect((await req("GET", `/recipients/${id}/activity?date=2026-13-01`, token)).status).toBe(400);
      const outsider = await makeUser("CARE_WORKER");
      const denied = await req("GET", `/recipients/${id}/activity`, tokenOf(outsider.id, "CARE_WORKER"));
      expect(denied.status).toBe(404);
      expect(denied.body.error?.code).toBe("RESOURCE_NOT_FOUND");
    });

    it("배정되지 않은 담당자의 상세·배정 조회는 404 RESOURCE_NOT_FOUND다", async () => {
      const { id } = await assignedRecipient();
      const outsider = await makeUser("SOCIAL_WORKER");
      const token = tokenOf(outsider.id, "SOCIAL_WORKER");
      for (const url of [`/recipients/${id}`, `/recipients/${id}/assignments`]) {
        const res = await req("GET", url, token);
        expect(res.status).toBe(404);
        expect(res.body.error?.code).toBe("RESOURCE_NOT_FOUND");
      }
    });

    it("관리자 상세는 상세 주소를 주고 볼 때마다 감사 로그를 남긴다", async () => {
      const id = await createRecipient();
      const first = await req("GET", `/recipients/${id}`, adminToken);
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({ addressDetail: ADDRESS_PLAIN, healthNotes: HEALTH_PLAIN, phone: PHONE_PLAIN });
      expect(first.body.data.emergencyContacts).toHaveLength(1);
      await req("GET", `/recipients/${id}`, adminToken);
      const rows = await auditOf("RECIPIENT_ADDRESS_VIEWED", id);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.actorId === adminId && Object.keys(row.detail as object).length === 0)).toBe(true);
    });

    it("없는 대상자는 관리자에게 404, 담당자에게 403이다", async () => {
      const missing = randomUUID();
      expect((await req("GET", `/recipients/${missing}`, adminToken)).status).toBe(404);
      const worker = await makeUser("CARE_WORKER");
      expect((await req("GET", `/recipients/${missing}`, tokenOf(worker.id, "CARE_WORKER"))).status).toBe(404);
      expect((await req("GET", `/recipients/not-a-uuid`, adminToken)).status).toBe(400);
    });

    it("로그인하지 않으면 401이고 연결 없는 보호자는 열 수 없다(403)", async () => {
      const id = await createRecipient();
      expect((await req("GET", "/recipients", null)).status).toBe(401);
      const guardian = await makeUser("GUARDIAN", { agencyId: null });
      expect((await req("GET", `/recipients/${id}`, tokenOf(guardian.id, "GUARDIAN"))).status).toBe(404);
    });
  });

  // ── 담당자 배정 (F-RCP-03, 완료 조건 4·5) ───────────────────────────────────
  describe("담당자 배정 PUT·GET /recipients/{recipientId}/assignments", () => {
    it("1차와 2차에 같은 사람을 넣으면 409 ASSIGNMENT_CONFLICT다", async () => {
      const id = await createRecipient();
      const worker = await reachableUser("CARE_WORKER");
      const social = await reachableUser("SOCIAL_WORKER");
      const res = await req("PUT", `/recipients/${id}/assignments`, adminToken, {
        assignments: [
          { userId: worker.id, alertPriority: 1 },
          { userId: worker.id, alertPriority: 2 },
          { userId: social.id, alertPriority: null },
        ],
      });
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe("ASSIGNMENT_CONFLICT");
      expect(await db.select().from(recipientAssignments).where(eq(recipientAssignments.recipientId, id))).toHaveLength(0);
    });

    it("같은 순서가 둘이어도 409다", async () => {
      const id = await createRecipient();
      const a = await reachableUser("CARE_WORKER");
      const b = await reachableUser("CARE_WORKER");
      const res = await req("PUT", `/recipients/${id}/assignments`, adminToken, {
        assignments: [
          { userId: a.id, alertPriority: 1 },
          { userId: b.id, alertPriority: 1 },
        ],
      });
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe("ASSIGNMENT_CONFLICT");
    });

    it("배정을 바꾸면 감사 로그에 남고 감사 로그에 개인정보가 없다", async () => {
      const id = await createRecipient();
      const primary = await reachableUser("CARE_WORKER");
      const secondary = await reachableUser("CARE_WORKER");
      const social = await reachableUser("SOCIAL_WORKER");
      const body = {
        assignments: [
          { userId: primary.id, alertPriority: 1 },
          { userId: secondary.id, alertPriority: 2 },
          { userId: social.id, alertPriority: null },
        ],
      };
      const res = await req("PUT", `/recipients/${id}/assignments`, adminToken, body);
      expect(res.status).toBe(200);
      const rows = await auditOf("ASSIGNMENT_CHANGED", id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorId: adminId, targetType: "RECIPIENT", result: "SUCCESS" });
      expect(rows[0]!.detail).toMatchObject({ assignmentCount: 3, addedCount: 3, removedCount: 0, priorityChangedCount: 0, primaryUserId: primary.id, secondaryUserId: secondary.id });
      // 같은 배정을 다시 보내면 바뀐 것이 없어 한 줄 더 남기지 않는다
      expect((await req("PUT", `/recipients/${id}/assignments`, adminToken, body)).status).toBe(200);
      expect(await auditOf("ASSIGNMENT_CHANGED", id)).toHaveLength(1);
      // 1차와 2차를 맞바꾸면 순서만 바뀐 것으로 센다
      const swapped = await req("PUT", `/recipients/${id}/assignments`, adminToken, {
        assignments: [
          { userId: secondary.id, alertPriority: 1 },
          { userId: primary.id, alertPriority: 2 },
          { userId: social.id, alertPriority: null },
        ],
      });
      expect(swapped.status, swapped.raw).toBe(200);
      const after = await auditOf("ASSIGNMENT_CHANGED", id);
      expect(after).toHaveLength(2);
      expect(after.map((row) => row.detail)).toContainEqual(expect.objectContaining({ addedCount: 0, removedCount: 0, priorityChangedCount: 2 }));
    });

    it("배정된 담당자는 배정을 조회할 수 있고 전체 교체는 403이다", async () => {
      const { id, primary, secondary, social } = await assignedRecipient();
      const token = tokenOf(primary.id, "CARE_WORKER");
      const get = await req("GET", `/recipients/${id}/assignments`, token);
      expect(get.status).toBe(200);
      expect(get.body.data.map((a: { userId: string }) => a.userId)).toEqual([primary.id, secondary.id, social.id]);
      const put = await req("PUT", `/recipients/${id}/assignments`, token, { assignments: [{ userId: primary.id, alertPriority: 1 }] });
      expect(put.status).toBe(403);
      expect(put.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      expect((await db.select().from(recipientAssignments).where(eq(recipientAssignments.recipientId, id))).length).toBe(3);
    });

    it("배정 조회 응답에 담당자마다 수신 가능 여부가 있고 전화번호는 없다", async () => {
      const id = await createRecipient();
      const ok1 = await reachableUser("CARE_WORKER");
      const noToken = await makeUser("CARE_WORKER");
      const social = await reachableUser("SOCIAL_WORKER");
      await req("PUT", `/recipients/${id}/assignments`, adminToken, {
        assignments: [
          { userId: ok1.id, alertPriority: 1 },
          { userId: noToken.id, alertPriority: 2 },
          { userId: social.id, alertPriority: null },
        ],
      });
      const res = await req("GET", `/recipients/${id}/assignments`, adminToken);
      expect(res.body.data).toEqual([
        expect.objectContaining({ userId: ok1.id, alertPriority: 1, isAlertReachable: true }),
        expect.objectContaining({ userId: noToken.id, alertPriority: 2, isAlertReachable: false }),
        expect.objectContaining({ userId: social.id, alertPriority: null, isAlertReachable: true }),
      ]);
      expect(res.raw).not.toContain("010-0000-0000");
      expect(Object.keys(res.body.data[0]).sort()).toEqual(["absence", "alertPriority", "isAlertReachable", "name", "role", "userId"]);
    });

    it("1·2차 각 1명과 사회복지사 1명 이상이 아니면 400이다", async () => {
      const id = await createRecipient();
      const a = await reachableUser("CARE_WORKER");
      const b = await reachableUser("CARE_WORKER");
      const social = await reachableUser("SOCIAL_WORKER");
      const noSocial = await req("PUT", `/recipients/${id}/assignments`, adminToken, {
        assignments: [
          { userId: a.id, alertPriority: 1 },
          { userId: b.id, alertPriority: 2 },
        ],
      });
      expect(noSocial.status).toBe(400);
      expect(noSocial.body.error?.details.fields).toEqual([{ field: "assignments", reason: "social_worker_required" }]);
      const noSecondary = await req("PUT", `/recipients/${id}/assignments`, adminToken, {
        assignments: [
          { userId: a.id, alertPriority: 1 },
          { userId: social.id, alertPriority: null },
        ],
      });
      expect(noSecondary.status).toBe(400);
      expect(noSecondary.body.error?.details.fields).toEqual([{ field: "assignments", reason: "secondary_required" }]);
      expect((await req("PUT", `/recipients/${id}/assignments`, adminToken, { assignments: [] })).status).toBe(400);
    });

    it("ACTIVE가 아니거나 다른 기관이거나 담당자 역할이 아닌 계정은 넣을 수 없다", async () => {
      const id = await createRecipient();
      const good = await reachableUser("CARE_WORKER");
      const social = await reachableUser("SOCIAL_WORKER");
      const suspended = await makeUser("CARE_WORKER", { status: "SUSPENDED" });
      const pending = await makeUser("CARE_WORKER", { status: "PENDING" });
      const foreign = await makeUser("CARE_WORKER", { agencyId: otherAgencyId });
      const guardian = await makeUser("GUARDIAN", { agencyId: null });
      const deleted = await makeUser("CARE_WORKER", { deletedAt: new Date() });
      for (const [bad, reason] of [
        [suspended, "user_not_assignable"],
        [pending, "user_not_assignable"],
        [guardian, "user_not_assignable"],
        [deleted, "user_not_assignable"],
        [foreign, "agency_mismatch"],
      ] as const) {
        const res = await req("PUT", `/recipients/${id}/assignments`, adminToken, {
          assignments: [
            { userId: good.id, alertPriority: 1 },
            { userId: bad.id, alertPriority: 2 },
            { userId: social.id, alertPriority: null },
          ],
        });
        expect(res.status, reason).toBe(400);
        expect(res.body.error?.details.fields).toEqual([{ field: "assignments[1].userId", reason }]);
      }
      expect((await req("PUT", `/recipients/${id}/assignments`, adminToken, { assignments: [{ userId: randomUUID(), alertPriority: 1 }] })).status).toBe(400);
    });

    it("없는 대상자의 배정은 404다", async () => {
      expect((await req("GET", `/recipients/${randomUUID()}/assignments`, adminToken)).status).toBe(404);
      const a = await reachableUser("CARE_WORKER");
      const b = await reachableUser("CARE_WORKER");
      const social = await reachableUser("SOCIAL_WORKER");
      const res = await req("PUT", `/recipients/${randomUUID()}/assignments`, adminToken, {
        assignments: [
          { userId: a.id, alertPriority: 1 },
          { userId: b.id, alertPriority: 2 },
          { userId: social.id, alertPriority: null },
        ],
      });
      expect(res.status).toBe(404);
    });

    it("진행 중인 사건이 있어도 배정을 바꿀 수 있고 이전 담당자는 바로 접근할 수 없다", async () => {
      const { id, primary, secondary, social } = await assignedRecipient();
      await incidentFor(id, "NOTIFYING_1ST");
      const replacement = await reachableUser("CARE_WORKER");
      const res = await req("PUT", `/recipients/${id}/assignments`, adminToken, {
        assignments: [
          { userId: replacement.id, alertPriority: 1 },
          { userId: secondary.id, alertPriority: 2 },
          { userId: social.id, alertPriority: null },
        ],
      });
      expect(res.status, res.raw).toBe(200);
      expect((await req("GET", `/recipients/${id}/assignments`, tokenOf(primary.id, "CARE_WORKER"))).status).toBe(404);
      expect((await req("GET", `/recipients/${id}/assignments`, tokenOf(replacement.id, "CARE_WORKER"))).status).toBe(200);
    });

    it("진행 중인 사건의 1차를 바꾸면 새 1차에게 사건 단계 알림이 바로 가고, 2차는 넘어갈 때 알리며, 타이머는 다시 잡지 않는다(#103 할 일 8)", async () => {
      const { id, primary, secondary, social } = await assignedRecipient();
      const dueAt = new Date(Date.now() + 30_000);
      const [incident] = await incidentFor(id, "NOTIFYING_1ST")
        .returning()
        .then(async ([row]) =>
          db.update(incidents).set({ currentStep: 1, stepEnteredAt: new Date(), timerPhase: "READ", timerDueAt: dueAt }).where(eq(incidents.id, row!.id)).returning(),
        );
      const replacement = await reachableUser("CARE_WORKER");
      const newSecond = await reachableUser("CARE_WORKER");
      const res = await req("PUT", `/recipients/${id}/assignments`, adminToken, {
        assignments: [
          { userId: replacement.id, alertPriority: 1 },
          { userId: newSecond.id, alertPriority: 2 },
          { userId: social.id, alertPriority: null },
          { userId: secondary.id, alertPriority: null },
        ],
      });
      expect(res.status, res.raw).toBe(200);
      const notes = await db.select().from(notifications).where(eq(notifications.incidentId, incident!.id));
      expect(notes.map((n) => [n.userId, n.type, n.step, n.channel, n.status])).toEqual([[replacement.id, "INCIDENT_STEP", 1, "EMERGENCY", "QUEUED"]]);
      expect(notes.some((n) => n.userId === primary.id || n.userId === newSecond.id)).toBe(false);
      const out = (await db.select().from(outboxMessages)).filter((row) => (row.envelope as { incidentId?: string }).incidentId === incident!.id);
      expect(out.map((row) => [row.messageType, (row.envelope as { payload: object }).payload])).toEqual([
        ["PUSH_SEND", { notificationId: notes[0]!.id, step: 1, target: "ASSIGNEE" }],
      ]);
      // 커밋 직후 발행했고, 메시지에는 이름이 없다
      expect(out[0]!.publishedAt).not.toBeNull();
      expect(sent.some((body) => body.includes(notes[0]!.id))).toBe(true);
      // 타이머는 다시 잡지 않는다
      const [after] = await db.select().from(incidents).where(eq(incidents.id, incident!.id));
      expect(after!.timerDueAt).toEqual(dueAt);

      // 바뀌지 않은 배정으로 다시 보내면 알리지 않는다
      const again = await req("PUT", `/recipients/${id}/assignments`, adminToken, {
        assignments: [
          { userId: replacement.id, alertPriority: 1 },
          { userId: newSecond.id, alertPriority: 2 },
          { userId: social.id, alertPriority: null },
        ],
      });
      expect(again.status, again.raw).toBe(200);
      expect(await db.select().from(notifications).where(eq(notifications.incidentId, incident!.id))).toHaveLength(1);
    });

    it("두 요청이 동시에 와도 한쪽이 이기고 1·2차는 각 1명이다", async () => {
      const id = await createRecipient();
      const people = await Promise.all([reachableUser("CARE_WORKER"), reachableUser("CARE_WORKER"), reachableUser("CARE_WORKER"), reachableUser("CARE_WORKER")]);
      const social = await reachableUser("SOCIAL_WORKER");
      const make = (first: number, second: number) => ({
        assignments: [
          { userId: people[first]!.id, alertPriority: 1 },
          { userId: people[second]!.id, alertPriority: 2 },
          { userId: social.id, alertPriority: null },
        ],
      });
      const results = await Promise.all([
        req("PUT", `/recipients/${id}/assignments`, adminToken, make(0, 1)),
        req("PUT", `/recipients/${id}/assignments`, adminToken, make(2, 3)),
        req("PUT", `/recipients/${id}/assignments`, adminToken, make(1, 0)),
      ]);
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      const rows = await db.select().from(recipientAssignments).where(eq(recipientAssignments.recipientId, id));
      expect(rows).toHaveLength(3);
      expect(rows.filter((r) => r.alertPriority === 1)).toHaveLength(1);
      expect(rows.filter((r) => r.alertPriority === 2)).toHaveLength(1);
    });
  });

  // ── 상태 (F-RCP-02·03, 완료 조건 3·6) ───────────────────────────────────────
  describe("ACTIVE 전환 PATCH /recipients/{recipientId}", () => {
    const toActive = (id: string, extra: Record<string, unknown> = {}) => req("PATCH", `/recipients/${id}`, adminToken, { status: "ACTIVE", ...extra });

    it("아무것도 갖추지 못하면 못 채운 조건을 모두 알려 주는 409다", async () => {
      const id = await createRecipient();
      const res = await toActive(id);
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe("RECIPIENT_ACTIVATION_NOT_READY");
      expect(res.body.error?.details).toEqual({ missing: ["ASSIGNMENT", "COLLECTION_CONSENT", "HEALTH_CONSENT", "ONLINE_DEVICE"] });
      const [row] = await db.select().from(recipients).where(eq(recipients.id, id));
      expect(row!.status).toBe("PREPARING");
    });

    it("1·2차 배정이 없으면 ACTIVE로 바꿀 수 없다", async () => {
      const id = await createRecipient(consent);
      await onlineDevice(id);
      const res = await toActive(id);
      expect(res.body.error?.details).toEqual({ missing: ["ASSIGNMENT"] });
    });

    it("수집 동의나 건강정보 처리 동의가 없으면 ACTIVE로 바꿀 수 없다", async () => {
      const { id } = await assignedRecipient();
      await onlineDevice(id);
      expect((await toActive(id)).body.error?.details).toEqual({ missing: ["COLLECTION_CONSENT", "HEALTH_CONSENT"] });
      await req("PATCH", `/recipients/${id}`, adminToken, { collectionConsentedAt: consent.collectionConsentedAt });
      expect((await toActive(id)).body.error?.details).toEqual({ missing: ["HEALTH_CONSENT"] });
    });

    it("온라인 감지 폰이 없으면 ACTIVE로 바꿀 수 없다(끊긴 폰·폐기된 폰은 세지 않음)", async () => {
      const { id } = await assignedRecipient();
      await req("PATCH", `/recipients/${id}`, adminToken, consent);
      await onlineDevice(id, offlineSec + 60);
      await db.insert(devices).values({ recipientId: id, location: "LIVING_ROOM", label: "거실", status: "REVOKED", revokedAt: new Date(), tokenId: randomUUID(), appVersion: "0.1.0", lastHeartbeatAt: sql`now()` });
      const res = await toActive(id);
      expect(res.status).toBe(409);
      expect(res.body.error?.details).toEqual({ missing: ["ONLINE_DEVICE"] });
    });

    it("1차나 2차가 수신 불가이면 ACTIVE로 바꿀 수 없다", async () => {
      const { id } = await assignedRecipient({ reachable: false });
      await req("PATCH", `/recipients/${id}`, adminToken, consent);
      await onlineDevice(id);
      const res = await toActive(id);
      expect(res.status).toBe(409);
      expect(res.body.error?.details).toEqual({ missing: ["ALERT_UNREACHABLE"] });
    });

    it("앱의 긴급 채널을 끈 1차는 수신 불가다", async () => {
      const { id, primary } = await assignedRecipient();
      await req("PATCH", `/recipients/${id}`, adminToken, consent);
      await onlineDevice(id);
      await db.update(pushTokens).set({ isEmergencyChannelEnabled: false }).where(eq(pushTokens.userId, primary.id));
      expect((await toActive(id)).body.error?.details).toEqual({ missing: ["ALERT_UNREACHABLE"] });
      await db.update(pushTokens).set({ isEmergencyChannelEnabled: true }).where(eq(pushTokens.userId, primary.id));
      expect((await toActive(id)).status).toBe(200);
    });

    it("조건이 모두 맞으면 ACTIVE가 되고 같은 요청에서 동의를 함께 보내도 된다", async () => {
      const { id } = await assignedRecipient();
      await onlineDevice(id);
      const res = await toActive(id, consent);
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toMatchObject({ status: "ACTIVE", onlineDeviceCount: 1 });
      const rows = await auditOf("RECIPIENT_UPDATED", id);
      expect(rows.at(-1)!.detail).toMatchObject({ statusFrom: "PREPARING", statusTo: "ACTIVE" });
      // 이미 ACTIVE이면 같은 값을 보내도 그대로 200
      expect((await toActive(id)).status).toBe(200);
    });

    it("이미 운영 중인 대상자의 수집 동의를 비우는 요청은 거절한다(철회 처리는 뒤에)", async () => {
      const { id } = await assignedRecipient();
      await onlineDevice(id);
      expect((await toActive(id, consent)).status).toBe(200);
      const res = await req("PATCH", `/recipients/${id}`, adminToken, { collectionConsentedAt: null });
      expect(res.status).toBe(400);
      expect(res.body.error?.details.fields).toEqual([{ field: "collectionConsentedAt", reason: "withdrawal_not_supported" }]);
    });
  });

  describe("INACTIVE 전환", () => {
    it("진행 중인 사건이 있으면 409 RECIPIENT_HAS_ACTIVE_INCIDENT이고 켜져 있는 감지 폰 수를 싣는다", async () => {
      const { id } = await assignedRecipient();
      await onlineDevice(id);
      await onlineDevice(id);
      await req("PATCH", `/recipients/${id}`, adminToken, { status: "ACTIVE", ...consent });
      await incidentFor(id, "NOTIFYING_1ST");
      const res = await req("PATCH", `/recipients/${id}`, adminToken, { status: "INACTIVE" });
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe("RECIPIENT_HAS_ACTIVE_INCIDENT");
      expect(res.body.error?.details).toEqual({ onlineDeviceCount: 2 });
      const [row] = await db.select().from(recipients).where(eq(recipients.id, id));
      expect(row!.status).toBe("ACTIVE");
    });

    it.each(["NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"] as const)("사건이 %s여도 운영을 종료할 수 없다", async (status) => {
      const id = await createRecipient();
      await incidentFor(id, status);
      const res = await req("PATCH", `/recipients/${id}`, adminToken, { status: "INACTIVE" });
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe("RECIPIENT_HAS_ACTIVE_INCIDENT");
    });

    it("끝난 사건만 있으면 INACTIVE로 바꿀 수 있고 대상자는 지워지지 않는다", async () => {
      const id = await createRecipient();
      await incidentFor(id, "RESOLVED");
      await incidentFor(id, "DISMISSED");
      const res = await req("PATCH", `/recipients/${id}`, adminToken, { status: "INACTIVE" });
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data.status).toBe("INACTIVE");
      const [row] = await db.select().from(recipients).where(eq(recipients.id, id));
      expect(row).toMatchObject({ status: "INACTIVE", deletedAt: null });
    });
  });

  describe("수정 PATCH /recipients/{recipientId}", () => {
    it("바꾼 필드만 고치고 암호화 칼럼은 다시 암호화한다", async () => {
      const id = await createRecipient();
      const res = await req("PATCH", `/recipients/${id}`, adminToken, { name: "가상대상자2", addressDetail: "가상 새 주소 12호", phone: null, healthNotes: null });
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toMatchObject({ name: "가상대상자2", addressDetail: "가상 새 주소 12호", phone: null, healthNotes: null, careGroup: "INTENSIVE" });
      const [row] = await db.select().from(recipients).where(eq(recipients.id, id));
      expect(await cipher.decrypt("address", row!.addressDetailEnc)).toBe("가상 새 주소 12호");
      expect(row!.phoneEnc).toBeNull();
      expect(row!.healthNotesEnc).toBeNull();
      const audit = await auditOf("RECIPIENT_UPDATED", id);
      expect(audit).toHaveLength(1);
      expect(audit[0]!.detail).toEqual({ changedCount: 4 });
    });

    it("빈 본문과 허용하지 않는 값은 400이다", async () => {
      const id = await createRecipient();
      expect((await req("PATCH", `/recipients/${id}`, adminToken, {})).status).toBe(400);
      expect((await req("PATCH", `/recipients/${id}`, adminToken, { status: "PREPARING" })).status).toBe(400);
      expect((await req("PATCH", `/recipients/${id}`, adminToken, { isAddressCheckResolved: false })).status).toBe(400);
      expect((await req("PATCH", `/recipients/${randomUUID()}`, adminToken, { name: "가상" })).status).toBe(404);
    });

    it("isAddressCheckResolved와 주소 수정은 주소 확인 필요 표시를 지운다", async () => {
      const a = await createRecipient();
      const b = await createRecipient();
      const c = await createRecipient();
      await db.update(recipients).set({ addressCheckRequiredAt: new Date() }).where(sql`${recipients.id} in (${a}, ${b}, ${c})`);
      const adminList = await req("GET", "/recipients?limit=100", adminToken);
      expect(adminList.body.data.find((r: { id: string }) => r.id === a).addressCheckRequiredAt).not.toBeNull();
      expect((await req("PATCH", `/recipients/${a}`, adminToken, { isAddressCheckResolved: true })).status).toBe(200);
      expect((await req("PATCH", `/recipients/${b}`, adminToken, { addressDetail: "가상 새 주소" })).status).toBe(200);
      expect((await req("PATCH", `/recipients/${c}`, adminToken, { name: "가상대상자3" })).status).toBe(200);
      const rows = await db.select().from(recipients).where(sql`${recipients.id} in (${a}, ${b}, ${c})`);
      const byId = new Map(rows.map((r) => [r.id, r.addressCheckRequiredAt]));
      expect(byId.get(a)).toBeNull();
      expect(byId.get(b)).toBeNull();
      expect(byId.get(c)).not.toBeNull();
    });

    it("담당자는 고칠 수 없다(403)", async () => {
      const { id, primary } = await assignedRecipient();
      const res = await req("PATCH", `/recipients/${id}`, tokenOf(primary.id, "CARE_WORKER"), { name: "가상" });
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    });

    it("담당자의 목록에서는 주소 확인 필요 표시가 보이지 않는다", async () => {
      const { id, primary } = await assignedRecipient();
      await db.update(recipients).set({ addressCheckRequiredAt: new Date() }).where(eq(recipients.id, id));
      const res = await req("GET", "/recipients?limit=100", tokenOf(primary.id, "CARE_WORKER"));
      expect(res.body.data.find((r: { id: string }) => r.id === id).addressCheckRequiredAt).toBeNull();
    });
  });

  // ── 사회복지사의 등록·수정 (#485, 명세 부록 B 352번) ───────────────────────────
  describe("사회복지사의 등록·수정 (#485)", () => {
    const SENSITIVE_KEYS = ["addressDetail", "emergencyContacts", "livingNotes", "healthNotes"];
    const expectNoSensitive = (res: { body: Body; raw: string }) => {
      for (const key of SENSITIVE_KEYS) expect(res.body.data, key).not.toHaveProperty(key);
      for (const plain of [ADDRESS_PLAIN, HEALTH_PLAIN, "가상보호자", "가상 생활환경"]) expect(res.raw, plain).not.toContain(plain);
    };

    it("사회복지사가 등록하면 PREPARING 대상자가 본인 기관에 생기고 본인에게 배정된다", async () => {
      const social = await makeUser("SOCIAL_WORKER");
      // 다른 기관 ID를 보내도 본인 기관에 만듭니다.
      const res = await req("POST", "/recipients", tokenOf(social.id, "SOCIAL_WORKER"), createBody({ agencyId: otherAgencyId, livingNotes: "가상 생활환경" }));
      // 기관 ID를 보내지 않아도 됩니다(care-app은 보내지 않음).
      const withoutAgency = await req("POST", "/recipients", tokenOf(social.id, "SOCIAL_WORKER"), createBody({ agencyId: undefined }));
      expect(withoutAgency.status, withoutAgency.raw).toBe(201);
      expect(withoutAgency.body.data.agencyId).toBe(agencyId);
      expect(res.status, res.raw).toBe(201);
      expect(res.body.data).toMatchObject({ status: "PREPARING", agencyId, name: "가상대상자", phone: PHONE_PLAIN });
      expectNoSensitive(res);
      const id = res.body.data.id as string;
      const [row] = await db.select().from(recipients).where(eq(recipients.id, id));
      expect(row).toMatchObject({ agencyId, status: "PREPARING" });
      // 상세 주소·전화번호·비상연락망·기저질환은 암호화해 저장합니다.
      for (const stored of [row!.addressDetailEnc, row!.phoneEnc!, row!.emergencyContactsEnc, row!.healthNotesEnc!]) {
        expect(stored.startsWith("local:v1:")).toBe(true);
      }
      expect(await cipher.decrypt("address", row!.addressDetailEnc)).toBe(ADDRESS_PLAIN);
      expect(row!.livingNotes).toBe("가상 생활환경");
      const assigned = await db.select().from(recipientAssignments).where(eq(recipientAssignments.recipientId, id));
      expect(assigned).toEqual([expect.objectContaining({ userId: social.id, alertPriority: null })]);
      const audit = await auditOf("RECIPIENT_CREATED", id);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actorId: social.id, result: "SUCCESS" });
      expect(audit[0]!.detail).toEqual({ status: "PREPARING", assignedCreator: true });
      // 등록한 사회복지사의 목록에 바로 보입니다.
      const list = await req("GET", "/recipients?limit=100", tokenOf(social.id, "SOCIAL_WORKER"));
      expect(list.body.data.map((r: { id: string }) => r.id)).toContain(id);
    });

    it("생활지원사·보호자는 등록할 수 없다(403)", async () => {
      for (const role of ["CARE_WORKER", "GUARDIAN"] as const) {
        const user = await makeUser(role);
        const res = await req("POST", "/recipients", tokenOf(user.id, role), createBody());
        expect(res.status, role).toBe(403);
        expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      }
    });

    it("배정된 사회복지사는 고칠 수 있고 응답에 상세 주소 등이 없다. 새 주소는 암호화해 저장한다", async () => {
      const { id, social } = await assignedRecipient();
      const res = await req("PATCH", `/recipients/${id}`, tokenOf(social.id, "SOCIAL_WORKER"), {
        name: "가상대상자4",
        addressDetail: "가상 바꾼 주소 7호",
        emergencyContacts: [],
        healthNotes: null,
      });
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toMatchObject({ name: "가상대상자4", status: "PREPARING" });
      expectNoSensitive(res);
      expect(res.raw).not.toContain("가상 바꾼 주소 7호");
      const [row] = await db.select().from(recipients).where(eq(recipients.id, id));
      expect(row!.addressDetailEnc.startsWith("local:v1:")).toBe(true);
      expect(await cipher.decrypt("address", row!.addressDetailEnc)).toBe("가상 바꾼 주소 7호");
      expect(row!.healthNotesEnc).toBeNull();
      const audit = await auditOf("RECIPIENT_UPDATED", id);
      expect(audit).toEqual([expect.objectContaining({ actorId: social.id, detail: { changedCount: 4 } })]);
    });

    it("배정되지 않은 사회복지사의 수정은 404 RESOURCE_NOT_FOUND이고 바뀌지 않는다", async () => {
      const id = await createRecipient();
      const other = await makeUser("SOCIAL_WORKER");
      const res = await req("PATCH", `/recipients/${id}`, tokenOf(other.id, "SOCIAL_WORKER"), { name: "가상침입" });
      expect(res.status).toBe(404);
      expect(res.body.error?.code).toBe("RESOURCE_NOT_FOUND");
      const [row] = await db.select().from(recipients).where(eq(recipients.id, id));
      expect(row!.name).toBe("가상대상자");
    });

    it("사회복지사가 보낸 ACTIVE 상태·기관·주소 확인함은 반영되지 않는다(403, 다른 항목도 바뀌지 않음, #958)", async () => {
      const { id, social } = await assignedRecipient();
      await onlineDevice(id);
      await req("PATCH", `/recipients/${id}`, adminToken, consent);
      // 다섯 조건이 모두 맞아 서버가 이미 운영 중으로 바꿨습니다(#956). 사회복지사의 `ACTIVE` 요청이 거절되는지 보려고 준비 중으로 되돌려 시작합니다.
      await db.update(recipients).set({ status: "PREPARING", addressCheckRequiredAt: new Date() }).where(eq(recipients.id, id));
      const token = tokenOf(social.id, "SOCIAL_WORKER");
      for (const extra of [{ status: "ACTIVE" }, { agencyId: otherAgencyId }, { isAddressCheckResolved: true }, { isGuardianAlertEnabled: true, status: "ACTIVE" }]) {
        const res = await req("PATCH", `/recipients/${id}`, token, { name: "가상바뀜", ...extra });
        expect(res.status, JSON.stringify(extra)).toBe(403);
        expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      }
      const [row] = await db.select().from(recipients).where(eq(recipients.id, id));
      expect(row).toMatchObject({ name: "가상대상자", status: "PREPARING", agencyId, isGuardianAlertEnabled: false });
      expect(row!.addressCheckRequiredAt).not.toBeNull();
    });

    it("운영 중이어도 사회복지사가 PREPARING으로 되돌릴 수 없다(계약이 먼저 400으로 막음, #958)", async () => {
      const { id, social } = await assignedRecipient();
      await db.update(recipients).set({ status: "ACTIVE" }).where(eq(recipients.id, id));
      const res = await req("PATCH", `/recipients/${id}`, tokenOf(social.id, "SOCIAL_WORKER"), { status: "PREPARING" });
      // 명세는 403이지만 계약 `RecipientStatusChange`가 ACTIVE·INACTIVE만 받아 본문 검증이 먼저 400으로 거릅니다(contracts는 #953에서만 고침).
      expect([res.status, res.body.error?.code]).toEqual([400, "VALIDATION_FAILED"]);
      const [row] = await db.select().from(recipients).where(eq(recipients.id, id));
      expect(row!.status).toBe("ACTIVE");
    });

    it("배정된 사회복지사가 공유 알림을 켜고 끈다(F-RCP-04 3번, #958)", async () => {
      const { id, social } = await assignedRecipient();
      const token = tokenOf(social.id, "SOCIAL_WORKER");
      const on = await req("PATCH", `/recipients/${id}`, token, { isGuardianAlertEnabled: true });
      expect(on.status, on.raw).toBe(200);
      expect(on.body.data.isGuardianAlertEnabled).toBe(true);
      expect((await db.select().from(recipients).where(eq(recipients.id, id)))[0]!.isGuardianAlertEnabled).toBe(true);
      const off = await req("PATCH", `/recipients/${id}`, token, { isGuardianAlertEnabled: false });
      expect(off.status, off.raw).toBe(200);
      expect((await db.select().from(recipients).where(eq(recipients.id, id)))[0]!.isGuardianAlertEnabled).toBe(false);
      // 배정되지 않은 사회복지사는 못 바꾼다
      const other = await makeUser("SOCIAL_WORKER");
      const denied = await req("PATCH", `/recipients/${id}`, tokenOf(other.id, "SOCIAL_WORKER"), { isGuardianAlertEnabled: true });
      expect([denied.status, denied.body.error?.code]).toEqual([404, "RESOURCE_NOT_FOUND"]);
      expect((await db.select().from(recipients).where(eq(recipients.id, id)))[0]!.isGuardianAlertEnabled).toBe(false);
    });

    it("배정된 사회복지사가 운영을 종료한다(INACTIVE). 진행 중인 사건이 있으면 관리자와 같이 409이고 켜진 감지 폰 수를 싣는다 (#958)", async () => {
      const { id, social } = await assignedRecipient();
      await onlineDevice(id);
      await db.update(recipients).set({ status: "ACTIVE" }).where(eq(recipients.id, id));
      const token = tokenOf(social.id, "SOCIAL_WORKER");
      await incidentFor(id, "NOTIFYING_1ST");
      const blocked = await req("PATCH", `/recipients/${id}`, token, { status: "INACTIVE" });
      expect([blocked.status, blocked.body.error?.code]).toEqual([409, "RECIPIENT_HAS_ACTIVE_INCIDENT"]);
      expect(blocked.body.error?.details).toEqual({ onlineDeviceCount: 1 });
      expect((await db.select().from(recipients).where(eq(recipients.id, id)))[0]!.status).toBe("ACTIVE");

      await db.update(incidents).set({ status: "RESOLVED" }).where(eq(incidents.recipientId, id));
      const res = await req("PATCH", `/recipients/${id}`, token, { status: "INACTIVE" });
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data.status).toBe("INACTIVE");
      const [row] = await db.select().from(recipients).where(eq(recipients.id, id));
      expect(row).toMatchObject({ status: "INACTIVE", deletedAt: null });
      const [audit] = await auditOf("RECIPIENT_UPDATED", id).then((rows) => rows.filter((r) => r.actorId === social.id));
      expect(audit).toMatchObject({ detail: { statusFrom: "ACTIVE", statusTo: "INACTIVE" } });
    });

    it("사회복지사는 공유 알림을 켠 채로 등록할 수 있다(F-RCP-02 6번, #958)", async () => {
      const social = await makeUser("SOCIAL_WORKER");
      const res = await req("POST", "/recipients", tokenOf(social.id, "SOCIAL_WORKER"), createBody({ isGuardianAlertEnabled: true }));
      expect(res.status, res.raw).toBe(201);
      const [row] = await db.select().from(recipients).where(eq(recipients.id, res.body.data.id as string));
      expect(row).toMatchObject({ isGuardianAlertEnabled: true, status: "PREPARING" });
    });

    it("view=edit는 배정된 사회복지사에게 수정 화면 값을 주고 상세 주소 등은 주지 않는다", async () => {
      const { id, social, primary } = await assignedRecipient();
      const res = await req("GET", `/recipients/${id}?view=edit`, tokenOf(social.id, "SOCIAL_WORKER"));
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toMatchObject({ id, birthDate: "1945-03-02", benefitType: "BASIC", phone: PHONE_PLAIN, sleepStart: "22:00" });
      expectNoSensitive(res);
      // 상세 주소를 열지 않으므로 조회 감사 로그도 없습니다.
      expect(await auditOf("RECIPIENT_ADDRESS_VIEWED", id)).toHaveLength(0);
      const unassigned = await makeUser("SOCIAL_WORKER");
      expect((await req("GET", `/recipients/${id}?view=edit`, tokenOf(unassigned.id, "SOCIAL_WORKER"))).body.error?.code).toBe("RESOURCE_NOT_FOUND");
      for (const [token, label] of [
        [tokenOf(primary.id, "CARE_WORKER"), "CARE_WORKER"],
        [adminToken, "ADMIN"],
      ] as const) {
        const forbidden = await req("GET", `/recipients/${id}?view=edit`, token);
        expect(forbidden.status, label).toBe(403);
        expect(forbidden.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      }
      expect((await req("GET", `/recipients/${id}?view=other`, tokenOf(social.id, "SOCIAL_WORKER"))).status).toBe(400);
    });

    it("view 없이 부르면 사회복지사는 지금처럼 담당자 상세를 받는다", async () => {
      const { id, social } = await assignedRecipient();
      const res = await req("GET", `/recipients/${id}`, tokenOf(social.id, "SOCIAL_WORKER"));
      expect(res.status).toBe(200);
      expect(res.body.data).toHaveProperty("assignees");
      expect(res.body.data).not.toHaveProperty("birthDate");
    });
  });

  // ── 사회복지사의 담당자 배정 (F-RCP-03 1번, 부록 B 356번, #957) ──────────────────
  describe("배정 후보 GET /recipients/{recipientId}/assignable-staff와 사회복지사의 배정 저장 (#957)", () => {
    it("관리자와 배정된 사회복지사는 그 기관의 ACTIVE 생활지원사·사회복지사를 받고, 항목에 전화번호·이메일이 없다", async () => {
      const { id, primary, secondary, social } = await assignedRecipient();
      const unreachable = await makeUser("CARE_WORKER");
      const suspended = await makeUser("CARE_WORKER", { status: "SUSPENDED" });
      const deleted = await makeUser("SOCIAL_WORKER", { deletedAt: new Date() });
      const otherAgency = await makeUser("CARE_WORKER", { agencyId: otherAgencyId });
      const guardian = await makeUser("GUARDIAN");
      for (const token of [adminToken, tokenOf(social.id, "SOCIAL_WORKER")]) {
        const res = await req("GET", `/recipients/${id}/assignable-staff`, token);
        expect(res.status, res.raw).toBe(200);
        const items = res.body.data as { userId: string; role: string; isAlertReachable: boolean }[];
        const ids = items.map((item) => item.userId);
        expect(ids).toEqual(expect.arrayContaining([primary.id, secondary.id, social.id, unreachable.id]));
        for (const excluded of [suspended.id, deleted.id, otherAgency.id, guardian.id, adminId]) expect(ids).not.toContain(excluded);
        for (const item of items) {
          expect(Object.keys(item).sort()).toEqual(["isAlertReachable", "name", "role", "userId"]);
          expect(["CARE_WORKER", "SOCIAL_WORKER"]).toContain(item.role);
        }
        expect(items.find((item) => item.userId === primary.id)?.isAlertReachable).toBe(true);
        expect(items.find((item) => item.userId === unreachable.id)?.isAlertReachable).toBe(false);
        // makeUser가 넣은 가상 전화번호(암호문)와 로그인 아이디가 응답에 없습니다.
        expect(res.raw).not.toContain("010-0000-0000");
        expect(res.raw).not.toContain(primary.loginId);
        expect(res.raw).not.toContain("local:v1:");
      }
    });

    it("배정되지 않은 사회복지사는 404 RESOURCE_NOT_FOUND, 생활지원사·보호자는 403 AUTH_ROLE_FORBIDDEN이다", async () => {
      const { id, primary } = await assignedRecipient();
      const outsider = await makeUser("SOCIAL_WORKER");
      const notAssigned = await req("GET", `/recipients/${id}/assignable-staff`, tokenOf(outsider.id, "SOCIAL_WORKER"));
      expect(notAssigned.status).toBe(404);
      expect(notAssigned.body.error?.code).toBe("RESOURCE_NOT_FOUND");
      const guardian = await makeUser("GUARDIAN");
      for (const token of [tokenOf(primary.id, "CARE_WORKER"), tokenOf(guardian.id, "GUARDIAN")]) {
        const res = await req("GET", `/recipients/${id}/assignable-staff`, token);
        expect(res.status).toBe(403);
        expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      }
      expect((await req("GET", `/recipients/${randomUUID()}/assignable-staff`, adminToken)).status).toBe(404);
    });

    it("사회복지사가 등록한 대상자에 자신을 2차로 두고 1차를 배정하면 저장되고 감사 로그의 주체가 그 사회복지사다", async () => {
      const social = await reachableUser("SOCIAL_WORKER");
      const created = await req("POST", "/recipients", tokenOf(social.id, "SOCIAL_WORKER"), createBody({ agencyId: undefined }));
      expect(created.status, created.raw).toBe(201);
      const id = created.body.data.id as string;
      const primary = await reachableUser("CARE_WORKER");
      const res = await req("PUT", `/recipients/${id}/assignments`, tokenOf(social.id, "SOCIAL_WORKER"), {
        assignments: [
          { userId: primary.id, alertPriority: 1 },
          { userId: social.id, alertPriority: 2 },
        ],
      });
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data.map((a: { userId: string; alertPriority: number | null }) => [a.userId, a.alertPriority])).toEqual([
        [primary.id, 1],
        [social.id, 2],
      ]);
      const audit = await auditOf("ASSIGNMENT_CHANGED", id);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actorId: social.id, result: "SUCCESS" });
      // 배정 조회도 그 사회복지사에게 열려 있습니다.
      expect((await req("GET", `/recipients/${id}/assignments`, tokenOf(social.id, "SOCIAL_WORKER"))).status).toBe(200);
    });

    it("사회복지사가 자신을 뺀 배정을 저장하면 400 VALIDATION_FAILED(self_required)이고 배정은 그대로다", async () => {
      const { id, primary, secondary, social } = await assignedRecipient();
      const otherSocial = await reachableUser("SOCIAL_WORKER");
      const res = await req("PUT", `/recipients/${id}/assignments`, tokenOf(social.id, "SOCIAL_WORKER"), {
        assignments: [
          { userId: primary.id, alertPriority: 1 },
          { userId: secondary.id, alertPriority: 2 },
          { userId: otherSocial.id, alertPriority: null },
        ],
      });
      expect(res.status).toBe(400);
      expect(res.body.error?.code).toBe("VALIDATION_FAILED");
      expect(res.body.error?.details).toEqual({ assignments: "self_required" });
      const rows = await db.select().from(recipientAssignments).where(eq(recipientAssignments.recipientId, id));
      expect(rows.map((row) => row.userId).sort()).toEqual([primary.id, secondary.id, social.id].sort());
      // 관리자는 사회복지사를 바꿀 수 있습니다(자신 포함 규칙은 사회복지사에게만).
      const byAdmin = await req("PUT", `/recipients/${id}/assignments`, adminToken, {
        assignments: [
          { userId: primary.id, alertPriority: 1 },
          { userId: secondary.id, alertPriority: 2 },
          { userId: otherSocial.id, alertPriority: null },
        ],
      });
      expect(byAdmin.status, byAdmin.raw).toBe(200);
    });

    it("배정되지 않은 사회복지사의 배정 저장은 404 RESOURCE_NOT_FOUND이고 배정은 그대로다", async () => {
      const { id, primary, secondary, social } = await assignedRecipient();
      const outsider = await reachableUser("SOCIAL_WORKER");
      const res = await req("PUT", `/recipients/${id}/assignments`, tokenOf(outsider.id, "SOCIAL_WORKER"), {
        assignments: [
          { userId: primary.id, alertPriority: 1 },
          { userId: secondary.id, alertPriority: 2 },
          { userId: outsider.id, alertPriority: null },
        ],
      });
      expect(res.status).toBe(404);
      expect(res.body.error?.code).toBe("RESOURCE_NOT_FOUND");
      const rows = await db.select().from(recipientAssignments).where(eq(recipientAssignments.recipientId, id));
      expect(rows.map((row) => row.userId).sort()).toEqual([primary.id, secondary.id, social.id].sort());
    });

    it("사회복지사의 저장에도 기존 검사(1차 필수, 다른 기관)가 그대로 걸린다", async () => {
      const { id, social } = await assignedRecipient();
      const otherAgency = await makeUser("CARE_WORKER", { agencyId: otherAgencyId });
      const token = tokenOf(social.id, "SOCIAL_WORKER");
      const noPrimary = await req("PUT", `/recipients/${id}/assignments`, token, { assignments: [{ userId: social.id, alertPriority: 2 }] });
      expect(noPrimary.status).toBe(400);
      expect(noPrimary.body.error?.details.fields).toEqual([{ field: "assignments", reason: "primary_required" }]);
      const mismatch = await req("PUT", `/recipients/${id}/assignments`, token, {
        assignments: [
          { userId: otherAgency.id, alertPriority: 1 },
          { userId: social.id, alertPriority: 2 },
        ],
      });
      expect(mismatch.status).toBe(400);
      expect(mismatch.body.error?.details.fields).toEqual([{ field: "assignments[0].userId", reason: "agency_mismatch" }]);
    });
  });

  // ── 사용자 목록, 정지 불가 검사 ─────────────────────────────────────────────
  describe("GET /users?status=ACTIVE", () => {
    it("관리자만 부를 수 있고 같은 기관의 ACTIVE 계정만 주며 전화번호는 없다", async () => {
      const worker = await makeUser("CARE_WORKER");
      const suspended = await makeUser("CARE_WORKER", { status: "SUSPENDED" });
      const deleted = await makeUser("CARE_WORKER", { deletedAt: new Date() });
      const foreign = await makeUser("CARE_WORKER", { agencyId: otherAgencyId });
      const asAgencyAdmin = await makeUser("ADMIN", { agencyId });
      const token = tokenOf(asAgencyAdmin.id, "ADMIN");
      const res = await req("GET", "/users?status=ACTIVE&limit=100", token);
      expect(res.status).toBe(200);
      const ids = (res.body.data as Array<{ id: string }>).map((u) => u.id);
      expect(ids).toContain(worker.id);
      for (const excluded of [suspended.id, deleted.id, foreign.id]) expect(ids).not.toContain(excluded);
      expect(Object.keys(res.body.data[0]).sort()).toEqual(["agencyId", "appliedAt", "id", "name", "role", "status"]);
      expect(res.raw).not.toContain("010-0000-0000");
      expect((await req("GET", "/users?status=ACTIVE", tokenOf(worker.id, "CARE_WORKER"))).status).toBe(403);
      expect((await req("GET", "/users?status=NOPE", token)).status).toBe(400);
    });

    it("역할로 거르고 커서로 나눠 받는다", async () => {
      const socials = await Promise.all([makeUser("SOCIAL_WORKER"), makeUser("SOCIAL_WORKER"), makeUser("SOCIAL_WORKER")]);
      const first = await req("GET", "/users?status=ACTIVE&role=SOCIAL_WORKER&limit=2", adminToken);
      expect(first.body.data).toHaveLength(2);
      expect(first.body.meta?.nextCursor).toBeTruthy();
      const collected = [...first.body.data];
      let cursor: string | null | undefined = first.body.meta?.nextCursor;
      while (cursor) {
        const next = await req("GET", `/users?status=ACTIVE&role=SOCIAL_WORKER&limit=2&cursor=${cursor}`, adminToken);
        collected.push(...next.body.data);
        cursor = next.body.meta?.nextCursor;
      }
      expect(collected.every((u: { role: string }) => u.role === "SOCIAL_WORKER")).toBe(true);
      const ids = collected.map((u: { id: string }) => u.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const s of socials) expect(ids).toContain(s.id);
    });
  });

  describe("1·2차 배정 계정 정지 불가 검사 (정지 API는 #163)", () => {
    it("1차·2차로 배정된 계정은 409 USER_HAS_ALERT_ASSIGNMENT, 순서 없는 배정과 배정 없는 계정은 통과한다", async () => {
      const { primary, secondary, social } = await assignedRecipient();
      await expect(assertCanSuspend(db, primary.id)).rejects.toMatchObject({ code: "USER_HAS_ALERT_ASSIGNMENT", httpStatus: 409 });
      await expect(assertCanSuspend(db, secondary.id)).rejects.toMatchObject({ code: "USER_HAS_ALERT_ASSIGNMENT" });
      await expect(assertCanSuspend(db, social.id)).resolves.toBeUndefined();
      const free = await makeUser("CARE_WORKER");
      await expect(assertCanSuspend(db, free.id)).resolves.toBeUndefined();
    });

    it("배정을 바꾸면 이전 1차는 정지할 수 있다", async () => {
      const { id, primary, secondary, social } = await assignedRecipient();
      const replacement = await reachableUser("CARE_WORKER");
      await req("PUT", `/recipients/${id}/assignments`, adminToken, {
        assignments: [
          { userId: replacement.id, alertPriority: 1 },
          { userId: secondary.id, alertPriority: 2 },
          { userId: social.id, alertPriority: null },
        ],
      });
      await expect(assertCanSuspend(db, primary.id)).resolves.toBeUndefined();
    });

    // 정지와 배정 저장이 겹쳐도 정지된 계정이 1·2차로 남지 않습니다(#1143). 잠금 순서를 정하려고 별도 연결로 행을 잡아 둡니다.
    /** 이 시험 DB에서 잠금을 기다리는 연결이 `count`개가 될 때까지 기다립니다. */
    async function waitForLockWaiters(count: number) {
      await vi.waitFor(
        async () => {
          const { rows } = await pool.query("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'");
          expect(rows[0].waiting).toBe(count);
        },
        { timeout: 5_000, interval: 20 },
      );
    }

    /** `lock`으로 잡은 행을 쥔 채 `during`을 하고 커밋합니다. */
    async function whileHolding(lock: (client: pg.PoolClient) => Promise<unknown>, during: () => Promise<unknown>) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await lock(client);
        await during();
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    }

    const assignmentsBody = (first: string, second: string, social: string) => ({
      assignments: [
        { userId: first, alertPriority: 1 },
        { userId: second, alertPriority: 2 },
        { userId: social, alertPriority: null },
      ],
    });
    const primaryOf = async (recipientId: string) =>
      (await db.select().from(recipientAssignments).where(and(eq(recipientAssignments.recipientId, recipientId), eq(recipientAssignments.alertPriority, 1))))[0]?.userId;

    it("정지가 먼저 진행 중이면 배정 저장은 기다렸다가 400이고 배정은 그대로다", async () => {
      const { id, primary, secondary, social } = await assignedRecipient();
      const target = await reachableUser("CARE_WORKER");
      let put: ReturnType<typeof req> | undefined;
      await whileHolding(
        async (client) => {
          await client.query("SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [target.id]);
          await client.query("UPDATE users SET status = 'SUSPENDED' WHERE id = $1", [target.id]);
        },
        async () => {
          put = req("PUT", `/recipients/${id}/assignments`, adminToken, assignmentsBody(target.id, secondary.id, social.id));
          await waitForLockWaiters(1);
        },
      );
      const res = await put!;
      expect(res.status, res.raw).toBe(400);
      expect(res.body.error?.details.fields).toEqual([{ field: "assignments[0].userId", reason: "user_not_assignable" }]);
      expect(await primaryOf(id)).toBe(primary.id);
    });

    it("배정 저장이 먼저 진행 중이면 정지는 기다렸다가 409 USER_HAS_ALERT_ASSIGNMENT이고 계정은 ACTIVE다", async () => {
      const { id, secondary, social } = await assignedRecipient();
      const target = await reachableUser("CARE_WORKER");
      const account = createAccountService({ db, logger: createLogger({ service: "test", level: "error", write: () => undefined }) });
      let put: ReturnType<typeof req> | undefined;
      let suspend: Promise<unknown> | undefined;
      await whileHolding(
        // 이전 배정 행을 잡아 두면 배정 저장은 계정을 검사한 뒤, 배정을 바꾸는 곳에서 멈춥니다.
        (client) => client.query("SELECT 1 FROM recipient_assignments WHERE recipient_id = $1 FOR UPDATE", [id]),
        async () => {
          put = req("PUT", `/recipients/${id}/assignments`, adminToken, assignmentsBody(target.id, secondary.id, social.id));
          await waitForLockWaiters(1);
          suspend = account.act(adminId, target.id, { action: "SUSPEND" }, randomUUID()).catch((err: unknown) => err);
          await waitForLockWaiters(2);
        },
      );
      const res = await put!;
      expect(res.status, res.raw).toBe(200);
      expect(await suspend).toMatchObject({ code: "USER_HAS_ALERT_ASSIGNMENT", httpStatus: 409 });
      expect(await primaryOf(id)).toBe(target.id);
      const [row] = await db.select({ status: users.status }).from(users).where(eq(users.id, target.id));
      expect(row!.status).toBe("ACTIVE");
    });
  });

  describe("로그에 개인정보가 남지 않는다", () => {
    it("요청·오류 로그에 주소·전화번호·기저질환이 없다", async () => {
      await createRecipient();
      await req("POST", "/recipients", adminToken, createBody({ name: undefined }));
      const joined = logLines.join("\n");
      for (const plain of [ADDRESS_PLAIN, PHONE_PLAIN, HEALTH_PLAIN, "010-7777-6666"]) expect(joined).not.toContain(plain);
    });
  });
});

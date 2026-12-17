import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig, type DetectionConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";

// 이슈 #123 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 사람·전화번호는 모두 가상 값입니다. 진행 중 사건은 표에 행을 직접 넣어 만듭니다(사건 생성 API는 다른 이슈).

const TEST_DB_URL = process.env.TEST_DB_URL;
const baseConfig = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const PHONE_PLAIN = "010-5555-4444";
const { agencies, auditLogs, incidents, recipientAssignments, recipients, users } = schema;
type Role = (typeof users.$inferInsert)["role"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
  meta?: { nextCursor?: string | null; traceId: string };
}

describe.skipIf(!TEST_DB_URL)("서버 없이 보는 목록·늦은 열람 기록·버전 확인 (#123)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let agencyId: string;
  let appPlain: FastifyInstance;
  /** 최소 지원 `1.10.0`, 보안 차단 `1.2.0` */
  let appChecked: FastifyInstance;
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
  const withVersions = (min: string | null, blocked: string | null): DetectionConfig => ({
    ...baseConfig,
    auth: { ...baseConfig.auth, min_supported_version: min, security_blocked_version: blocked },
  });

  async function build(config: DetectionConfig): Promise<FastifyInstance> {
    const logger = createLogger({ service: "test", level: "error", write: () => undefined });
    return buildApp({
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
      incidents: { db, config, jwtSecret: SECRET, cipher, logger },
      offlineViewLogs: { db, jwtSecret: SECRET },
      clientVersion: { db, config, jwtSecret: SECRET },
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
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
    appPlain = await build(withVersions(null, null));
    appChecked = await build(withVersions("1.10.0", "1.2.0"));
  });

  afterAll(async () => {
    await appPlain?.close();
    await appChecked?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  // ── 도우미 ─────────────────────────────────────────────────────────────
  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: baseConfig.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role) {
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
      })
      .returning();
    return row!;
  }

  async function makeRecipient(name = "가상대상자") {
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(3).toString("hex").toUpperCase()}`,
        name,
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: await cipher.encrypt("address", "가상아파트 비밀동 999호"),
        phoneEnc: await cipher.encrypt("phone", PHONE_PLAIN),
        healthNotesEnc: await cipher.encrypt("health", "가상 기저질환 메모"),
        agencyId,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        emergencyContactsEnc: await cipher.encrypt("contact", JSON.stringify([{ name: "가상보호자", relationship: "자녀", phone: "010-7777-6666" }])),
        isGuardianAlertEnabled: true,
        sleepStart: "22:00",
        sleepEnd: "06:00",
        serviceStartDate: "2026-12-01",
        status: "ACTIVE",
      })
      .returning();
    return row!;
  }

  const assign = (recipientId: string, userId: string, alertPriority: 1 | 2 | null) =>
    db.insert(recipientAssignments).values({ recipientId, userId, alertPriority });

  const openIncident = async (recipientId: string, status: (typeof incidents.$inferInsert)["status"] = "NOTIFYING_1ST") => {
    const [row] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261217-${randomUUID().slice(0, 8)}`,
        recipientId,
        type: "FALL",
        status,
        escalationMode: "CHAIN",
        isTest: true,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: new Date(),
        receivedAt: new Date(),
      })
      .returning();
    return row!;
  };

  async function req(app: FastifyInstance, method: "GET" | "POST", url: string, token: string | null, options: { payload?: unknown; version?: string } = {}) {
    const headers: Record<string, string> = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (options.version !== undefined) headers["x-app-version"] = options.version;
    const res = await app.inject({ method, url: `/api/v1${url}`, headers, payload: options.payload as object | undefined });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body };
  }

  // ── 서버 없이 보는 목록 ────────────────────────────────────────────────
  describe("GET /recipients?view=offline-cache", () => {
    it("1·2차로 배정된 대상자의 번호·이름·전화번호만 주고, 주소·건강정보는 없다", async () => {
      const worker = await makeUser("CARE_WORKER");
      const mine = await makeRecipient("가상대상자A");
      await assign(mine.id, worker.id, 1);
      const res = await req(appPlain, "GET", "/recipients?view=offline-cache", tokenOf(worker.id, "CARE_WORKER"));
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toEqual([{ id: mine.id, recipientCode: mine.recipientCode, name: "가상대상자A", phone: PHONE_PLAIN }]);
      expect(res.raw).not.toContain("가상아파트");
      expect(res.raw).not.toContain("기저질환");
      expect(res.raw).not.toContain("addressRegion");
    });

    it("3번째 이후 배정(1·2차가 아님)·배정 안 된 대상자는 빠진다", async () => {
      const worker = await makeUser("CARE_WORKER");
      const primary = await makeRecipient();
      const third = await makeRecipient();
      const other = await makeRecipient();
      await assign(primary.id, worker.id, 2);
      await assign(third.id, worker.id, null);
      void other;
      const res = await req(appPlain, "GET", "/recipients?view=offline-cache", tokenOf(worker.id, "CARE_WORKER"));
      expect(res.body.data.map((item: { id: string }) => item.id)).toEqual([primary.id]);
    });

    it("1·2차가 아닌 담당자와 관리자는 빈 목록이다", async () => {
      const worker = await makeUser("SOCIAL_WORKER");
      const admin = await makeUser("ADMIN");
      const recipient = await makeRecipient();
      await assign(recipient.id, worker.id, null);
      expect((await req(appPlain, "GET", "/recipients?view=offline-cache", tokenOf(worker.id, "SOCIAL_WORKER"))).body.data).toEqual([]);
      expect((await req(appPlain, "GET", "/recipients?view=offline-cache", tokenOf(admin.id, "ADMIN"))).body.data).toEqual([]);
    });

    it("보호자는 받지 못한다(403)", async () => {
      const guardian = await makeUser("GUARDIAN");
      const res = await req(appPlain, "GET", "/recipients?view=offline-cache", tokenOf(guardian.id, "GUARDIAN"));
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    });
  });

  // ── 늦은 열람 기록 ─────────────────────────────────────────────────────
  describe("POST /offline-view-logs", () => {
    async function setup() {
      const worker = await makeUser("CARE_WORKER");
      const recipient = await makeRecipient();
      await assign(recipient.id, worker.id, 1);
      const incident = await openIncident(recipient.id);
      return { worker, recipient, incident, token: tokenOf(worker.id, "CARE_WORKER") };
    }
    const linesOf = (eventId: string) => db.select().from(auditLogs).where(eq(auditLogs.eventId, eventId));

    it("같은 eventId를 두 번 보내도 감사 로그는 1줄이고, 본 시각은 그대로 '늦게 기록됨'이 남는다", async () => {
      const { worker, recipient, incident, token } = await setup();
      const eventId = randomUUID();
      const viewedAt = "2026-12-17T01:02:03.000Z";
      const payload = { eventId, incidentId: incident.id, recipientId: recipient.id, viewedAt };
      const first = await req(appPlain, "POST", "/offline-view-logs", token, { payload });
      const second = await req(appPlain, "POST", "/offline-view-logs", token, { payload });
      expect(first.status, first.raw).toBe(201);
      expect(first.body.data).toEqual({ eventId, isDuplicate: false });
      expect(second.status, second.raw).toBe(200);
      expect(second.body.data).toEqual({ eventId, isDuplicate: true });
      const lines = await linesOf(eventId);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ action: "INCIDENT_PHONE_VIEWED", actorId: worker.id, targetId: incident.id, result: "SUCCESS" });
      expect(lines[0]!.occurredAt.toISOString()).toBe(viewedAt);
      expect(lines[0]!.detail).toMatchObject({ lateRecorded: true, recipientId: recipient.id });
      expect(JSON.stringify(lines[0]!.detail)).not.toContain(PHONE_PLAIN);
    });

    it("1·2차가 아닌 담당자와 다른 대상자의 사건은 거부한다", async () => {
      const { recipient, incident } = await setup();
      const third = await makeUser("CARE_WORKER");
      await assign(recipient.id, third.id, null);
      const stranger = await makeUser("CARE_WORKER");
      const body = (extra: Record<string, unknown> = {}) => ({ eventId: randomUUID(), incidentId: incident.id, recipientId: recipient.id, viewedAt: "2026-12-17T01:00:00.000Z", ...extra });
      expect((await req(appPlain, "POST", "/offline-view-logs", tokenOf(third.id, "CARE_WORKER"), { payload: body() })).body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
      expect((await req(appPlain, "POST", "/offline-view-logs", tokenOf(stranger.id, "CARE_WORKER"), { payload: body() })).body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
      const { worker: other, recipient: otherRecipient, token } = await setup();
      void other;
      const mismatched = await req(appPlain, "POST", "/offline-view-logs", token, { payload: body({ recipientId: otherRecipient.id }) });
      expect(mismatched.status).toBe(404);
    });

    it("본문이 틀리면 400이다", async () => {
      const { token } = await setup();
      expect((await req(appPlain, "POST", "/offline-view-logs", token, { payload: { eventId: "abc" } })).status).toBe(400);
    });
  });

  // ── 버전 확인 ──────────────────────────────────────────────────────────
  describe("X-App-Version 확인 (최소 지원 1.10.0, 보안 차단 1.2.0)", () => {
    async function setup(withIncident: boolean) {
      const worker = await makeUser("CARE_WORKER");
      const recipient = await makeRecipient();
      await assign(recipient.id, worker.id, 1);
      const incident = withIncident ? await openIncident(recipient.id) : null;
      return { worker, recipient, incident, token: tokenOf(worker.id, "CARE_WORKER") };
    }

    it("최소 지원 버전보다 낮은 앱의 일반 요청은 403이고 details에 지금 버전과 필요한 버전이 있다", async () => {
      const { token } = await setup(false);
      const res = await req(appChecked, "GET", "/recipients", token, { version: "1.9.0" });
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("CLIENT_VERSION_UNSUPPORTED");
      expect(res.body.error?.details).toEqual({ currentVersion: "1.9.0", requiredVersion: "1.10.0", reason: null });
    });

    it("1.10.0은 1.9.0보다 높다: 최소 1.10.0일 때 1.10.0·1.11.0은 통과, 1.9.0은 403", async () => {
      const { token } = await setup(false);
      expect((await req(appChecked, "GET", "/recipients", token, { version: "1.10.0" })).status).toBe(200);
      expect((await req(appChecked, "GET", "/recipients", token, { version: "2.0.0" })).status).toBe(200);
      expect((await req(appChecked, "GET", "/recipients", token, { version: "1.9.0" })).status).toBe(403);
    });

    it("헤더가 없거나 주.부.수 형식이 아니면 검사 없이 통과한다", async () => {
      const { token } = await setup(false);
      expect((await req(appChecked, "GET", "/recipients", token)).status).toBe(200);
      for (const version of ["abc", "1.9", "1.9.0.1", "v1.9.0", "1.9.0-beta", "01.9.0", ""]) {
        expect((await req(appChecked, "GET", "/recipients", token, { version })).status, version).toBe(200);
      }
    });

    it("설정값이 비어 있으면 검사하지 않는다", async () => {
      const { token } = await setup(false);
      expect((await req(appPlain, "GET", "/recipients", token, { version: "0.0.1" })).status).toBe(200);
    });

    it("사건이 진행 중인 담당자가 긴급 경로를 부르면 최소 지원 버전보다 낮아도 통과한다", async () => {
      const { incident, token } = await setup(true);
      const res = await req(appChecked, "GET", `/incidents/${incident!.id}`, token, { version: "1.9.0" });
      expect(res.body.error?.code).not.toBe("CLIENT_VERSION_UNSUPPORTED");
      // ST-020이 부르는 타임라인도 긴급 경로다(검토 지적 반영)
      const timeline = await req(appChecked, "GET", `/incidents/${incident!.id}/timeline`, token, { version: "1.9.0" });
      expect(timeline.body.error?.code).not.toBe("CLIENT_VERSION_UNSUPPORTED");
      // 긴급 경로가 아닌 요청은 사건 중에도 막는다
      expect((await req(appChecked, "GET", "/recipients", token, { version: "1.9.0" })).status).toBe(403);
    });

    it("사건이 없거나 끝났거나 배정 밖인 담당자의 긴급 경로 요청은 막는다", async () => {
      const none = await setup(false);
      const other = await setup(true);
      const closed = await setup(true);
      await db.update(incidents).set({ status: "RESOLVED" }).where(and(eq(incidents.id, closed.incident!.id)));
      for (const { token } of [none, closed]) {
        const res = await req(appChecked, "GET", `/incidents/${other.incident!.id}`, token, { version: "1.9.0" });
        expect(res.status).toBe(403);
        expect(res.body.error?.code).toBe("CLIENT_VERSION_UNSUPPORTED");
      }
    });

    it("보안 차단 버전보다 낮으면 사건 중에도 403 SECURITY_BLOCKED이다", async () => {
      const { incident, token } = await setup(true);
      const res = await req(appChecked, "GET", `/incidents/${incident!.id}`, token, { version: "1.1.9" });
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("CLIENT_VERSION_UNSUPPORTED");
      expect(res.body.error?.details).toEqual({ currentVersion: "1.1.9", requiredVersion: "1.2.0", reason: "SECURITY_BLOCKED" });
    });

    it("기기 토큰·토큰 없는 요청에는 403을 내지 않는다", async () => {
      expect((await req(appChecked, "GET", "/recipients", null, { version: "1.0.0" })).body.error?.code).toBe("AUTH_TOKEN_INVALID");
      const res = await appChecked.inject({ method: "GET", url: "/api/v1/recipients", headers: { authorization: "Bearer device.token.value", "x-app-version": "1.0.0" } });
      expect(JSON.parse(res.body).error.code).toBe("AUTH_TOKEN_INVALID");
    });
  });
});

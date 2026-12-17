import { randomBytes, randomUUID } from "node:crypto";
import { IncidentOutcomeResponse } from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig, type Logger } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox, type Outbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";

// 이슈 #160 결과 분류 `PUT /incidents/{incidentId}/outcome`(F-INC-04)을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다.
// 조치 기록(#108)·보고서 승인(#141) API를 함께 띄워 조치 `FALSE_ALARM` 자동 기록, 보고서 승인 조건과의 관계를 봅니다.
// 사람·주소·전화번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");

const { agencies, auditLogs, incidents, recipientAssignments, recipients, reports, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type IncidentInsert = typeof incidents.$inferInsert;

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe.skipIf(!TEST_DB_URL)("결과 분류 (#160)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: Outbox;
  let app: FastifyInstance;
  let agencyId: string;
  const lines: string[] = [];
  const updated = vi.fn(async (_input: unknown) => undefined);
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
  const logger = (): Logger => createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) });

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
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
    app = await buildApp({
      logger: logger(),
      checkDatabase: async () => undefined,
      incidents: { db, config, jwtSecret: SECRET, cipher, logger: logger(), incidentUpdated: updated },
      actions: { db, outbox, config, jwtSecret: SECRET, logger: logger(), emergencyCall: null },
      reports: { db, outbox, jwtSecret: SECRET, logger: logger() },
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

  // ── 도우미 ─────────────────────────────────────────────────────────────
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
  type User = Awaited<ReturnType<typeof makeUser>>;
  const tokenOf = (user: User) => issueAccessToken({ userId: user.id, role: user.role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function request(method: "GET" | "POST" | "PUT", url: string, user: User | null, payload?: unknown) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: user ? { authorization: `Bearer ${tokenOf(user)}` } : {},
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body };
  }

  /** 1차·2차 생활지원사, 알림 순서 없는 사회복지사·생활지원사가 배정된 대상자와 배정되지 않은 담당자, 보호자, 관리자 */
  async function setup() {
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(3).toString("hex").toUpperCase()}`,
        name: "가상대상자",
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: await cipher.encrypt("address", "가상아파트 999호"),
        phoneEnc: await cipher.encrypt("phone", "010-9999-8888"),
        agencyId,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", JSON.stringify([{ name: "가상보호자", relationship: "자녀", phone: "010-7777-6666" }])),
        livingNotes: "가상 생활환경 메모",
        healthNotesEnc: await cipher.encrypt("health", "가상 기저질환 메모"),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    const primary = await makeUser("CARE_WORKER");
    const secondary = await makeUser("CARE_WORKER");
    const social = await makeUser("SOCIAL_WORKER");
    const viewOnly = await makeUser("CARE_WORKER");
    const outsider = await makeUser("CARE_WORKER");
    const guardian = await makeUser("GUARDIAN");
    const admin = await makeUser("ADMIN");
    await db.insert(recipientAssignments).values([
      { recipientId: recipient!.id, userId: primary.id, alertPriority: 1 },
      { recipientId: recipient!.id, userId: secondary.id, alertPriority: 2 },
      { recipientId: recipient!.id, userId: social.id, alertPriority: null },
      { recipientId: recipient!.id, userId: viewOnly.id, alertPriority: null },
    ]);
    return { recipient: recipient!, primary, secondary, social, viewOnly, outsider, guardian, admin };
  }

  /** 사건 한 건. 기본은 진행 중(1차 단계)입니다. 끝난 사건은 `status`·`closedAt`을 넘깁니다. */
  async function makeIncident(recipientId: string, overrides: Partial<IncidentInsert> = {}) {
    const [row] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261215-${randomBytes(4).toString("hex")}`,
        recipientId,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: sql`now() - interval '2 hours'` as unknown as Date,
        receivedAt: new Date(),
        currentStep: 1,
        stepEnteredAt: sql`now() - interval '2 hours'` as unknown as Date,
        timerPhase: "READ",
        timerDueAt: sql`now() + interval '1 minute'` as unknown as Date,
        score: 82,
        verification: "OK",
        features: { hipDropSpeed: 1.8 },
        ...overrides,
      })
      .returning();
    return row!;
  }
  const closedIncident = (recipientId: string, status: "RESOLVED" | "DISMISSED" = "RESOLVED") =>
    makeIncident(recipientId, {
      status,
      closeMethod: status === "RESOLVED" ? "VISIT" : "PHONE",
      closedAt: sql`now() - interval '1 hour'` as unknown as Date,
      timerPhase: null,
      timerDueAt: null,
      chainStoppedAt: sql`now() - interval '1 hour'` as unknown as Date,
    });

  const put = (incidentId: string, user: User | null, body: Record<string, unknown>) => request("PUT", `/incidents/${incidentId}/outcome`, user, body);
  const incidentOf = async (id: string) => (await db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const classifiedAudits = (incidentId: string) =>
    db.select().from(auditLogs).where(and(eq(auditLogs.targetId, incidentId), eq(auditLogs.action, "INCIDENT_RESULT_CLASSIFIED")));
  const action = (actionType: "ON_SITE" | "FALSE_ALARM" | "CALL_119", closeMethod?: string) => ({
    clientRequestId: randomUUID(),
    actionType,
    ...(actionType === "CALL_119" ? {} : { closeMethod: closeMethod ?? "VISIT" }),
  });

  // ── 저장과 반영 ──────────────────────────────────────────────────────────
  describe("저장", () => {
    it("끝난 사건에 결과를 저장하면 상세·목록 응답과 DB에 반영되고 감사 로그 INCIDENT_RESULT_CLASSIFIED가 한 줄 남는다", async () => {
      const s = await setup();
      const incident = await closedIncident(s.recipient.id, "DISMISSED");
      const res = await put(incident.id, s.primary, { outcome: "FALSE_ALARM", falseAlarmReason: "PICK_UP" });
      expect(res.status, res.raw).toBe(200);
      const data = IncidentOutcomeResponse.parse(res.body.data);
      expect(data).toMatchObject({ id: incident.id, outcome: "FALSE_ALARM", falseAlarmReason: "PICK_UP", status: "DISMISSED" });

      const row = await incidentOf(incident.id);
      expect(row).toMatchObject({ outcome: "FALSE_ALARM", falseAlarmReason: "PICK_UP", outcomeBy: s.primary.id, status: "DISMISSED" });
      expect(row.outcomeAt).not.toBeNull();

      const detail = await request("GET", `/incidents/${incident.id}`, s.secondary);
      expect(detail.body.data).toMatchObject({ outcome: "FALSE_ALARM", falseAlarmReason: "PICK_UP" });
      const list = await request("GET", "/incidents?limit=100", s.social);
      expect(list.body.data.find((item: { id: string }) => item.id === incident.id)).toMatchObject({ outcome: "FALSE_ALARM" });

      const audits = await classifiedAudits(incident.id);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actorId: s.primary.id, result: "SUCCESS" });
      expect(audits[0]!.detail).toMatchObject({ outcome: "FALSE_ALARM", falseAlarmReason: "PICK_UP", previousOutcome: null });
      // 감사 로그 detail에 이름·주소·전화번호가 없다
      expect(JSON.stringify(audits[0]!.detail)).not.toMatch(/가상대상자|가상아파트|010-/);
      expect(updated).toHaveBeenCalledWith(expect.objectContaining({ incidentId: incident.id, status: "DISMISSED", isNew: false }));
    });

    it("다시 저장(덮어쓰기)을 받고 사회복지사도 저장한다. 사유는 오탐이 아니면 null이다", async () => {
      const s = await setup();
      const incident = await closedIncident(s.recipient.id);
      expect((await put(incident.id, s.secondary, { outcome: "FALSE_ALARM", falseAlarmReason: null })).status).toBe(200);
      const res = await put(incident.id, s.social, { outcome: "REAL_FALL", falseAlarmReason: null });
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toMatchObject({ outcome: "REAL_FALL", falseAlarmReason: null });
      expect(await incidentOf(incident.id)).toMatchObject({ outcome: "REAL_FALL", falseAlarmReason: null, outcomeBy: s.social.id });
      const audits = await classifiedAudits(incident.id);
      expect(audits).toHaveLength(2);
      expect(audits.map((a) => a.actorId).sort()).toEqual([s.secondary.id, s.social.id].sort());
    });

    it("오탐이 아닌데 사유를 보내거나 값이 틀리면 400이고 저장하지 않는다", async () => {
      const s = await setup();
      const incident = await closedIncident(s.recipient.id);
      expect((await put(incident.id, s.primary, { outcome: "REAL_FALL", falseAlarmReason: "PICK_UP" })).status).toBe(400);
      expect((await put(incident.id, s.primary, { outcome: "MAYBE", falseAlarmReason: null })).status).toBe(400);
      expect((await put(incident.id, s.primary, { outcome: "OTHER" })).status).toBe(400);
      expect((await incidentOf(incident.id)).outcome).toBeNull();
      expect(await classifiedAudits(incident.id)).toHaveLength(0);
    });
  });

  // ── 권한과 상태 ──────────────────────────────────────────────────────────
  describe("권한과 상태", () => {
    it("보호자·관리자 토큰, 배정되지 않은 담당자, 알림 순서 없는 생활지원사는 403이고 인증이 없으면 401이다", async () => {
      const s = await setup();
      const incident = await closedIncident(s.recipient.id);
      const body = { outcome: "REAL_FALL", falseAlarmReason: null };
      const guardian = await put(incident.id, s.guardian, body);
      expect(guardian.status).toBe(403);
      expect(guardian.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      const admin = await put(incident.id, s.admin, body);
      expect(admin.status).toBe(403);
      expect(admin.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      const outsider = await put(incident.id, s.outsider, body);
      expect(outsider.status).toBe(403);
      expect(outsider.body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
      const viewOnly = await put(incident.id, s.viewOnly, body);
      expect(viewOnly.status).toBe(403);
      expect(viewOnly.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      expect((await put(incident.id, null, body)).status).toBe(401);
      expect((await put(randomUUID(), s.primary, body)).status).toBe(404);
      expect((await incidentOf(incident.id)).outcome).toBeNull();
      expect(await classifiedAudits(incident.id)).toHaveLength(0);
    });

    it("끝나지 않은 사건은 409 INCIDENT_NOT_CLOSED(details.status)이고 저장하지 않는다", async () => {
      for (const status of ["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"] as const) {
        // 대상자마다 진행 중 사건은 하나라 상태마다 대상자를 새로 만듭니다.
        const s = await setup();
        const incident = await makeIncident(s.recipient.id, { status });
        const res = await put(incident.id, s.primary, { outcome: "REAL_FALL", falseAlarmReason: null });
        expect(res.status, status).toBe(409);
        expect(res.body.error).toMatchObject({ code: "INCIDENT_NOT_CLOSED", details: { status } });
        expect((await incidentOf(incident.id)).outcome).toBeNull();
        expect(await classifiedAudits(incident.id)).toHaveLength(0);
      }
    });

    it("테스트 사건도 저장한다(지표에서 빼는 일은 #190)", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, { isTest: true, status: "RESOLVED", closeMethod: "VISIT", timerPhase: null, timerDueAt: null });
      expect((await put(incident.id, s.primary, { outcome: "OTHER", falseAlarmReason: null })).status).toBe(200);
      expect((await incidentOf(incident.id)).outcome).toBe("OTHER");
    });
  });

  // ── 조치 FALSE_ALARM 자동 기록과의 관계 ─────────────────────────────────
  describe("조치 FALSE_ALARM 자동 기록", () => {
    it("자동 기록된 사건에 사유만 넣으면 outcome은 그대로이고 사유가 저장된다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id);
      expect((await request("POST", `/incidents/${incident.id}/actions`, s.primary, action("FALSE_ALARM", "PHONE"))).status).toBe(200);
      expect(await incidentOf(incident.id)).toMatchObject({ status: "DISMISSED", outcome: "FALSE_ALARM", falseAlarmReason: null });

      const res = await put(incident.id, s.primary, { outcome: "FALSE_ALARM", falseAlarmReason: "SIT_OR_LIE" });
      expect(res.status, res.raw).toBe(200);
      expect(await incidentOf(incident.id)).toMatchObject({ outcome: "FALSE_ALARM", falseAlarmReason: "SIT_OR_LIE" });
    });

    it("사람이 사유 없이 오탐을 저장해도 조치가 119 신고로 바뀔 때 지워지지 않고, 자동 기록만 지워진다", async () => {
      const s = await setup();
      // 사람이 저장한 값: 오탐 조치 뒤 사유 없이 저장 → 2차가 119 신고로 바꿔도 남는다.
      const human = await makeIncident(s.recipient.id);
      expect((await request("POST", `/incidents/${human.id}/actions`, s.primary, action("FALSE_ALARM", "PHONE"))).status).toBe(200);
      expect((await put(human.id, s.social, { outcome: "FALSE_ALARM", falseAlarmReason: null })).status).toBe(200);
      const switched = await request("POST", `/incidents/${human.id}/actions`, s.secondary, action("CALL_119"));
      expect(switched.status, switched.raw).toBe(200);
      expect(await incidentOf(human.id)).toMatchObject({ status: "RESOLVED", outcome: "FALSE_ALARM", falseAlarmReason: null, outcomeBy: s.social.id });

      // 자동 기록만 있는 사건은 지금처럼 지워진다.
      const auto = await makeIncident(s.recipient.id);
      expect((await request("POST", `/incidents/${auto.id}/actions`, s.primary, action("FALSE_ALARM", "PHONE"))).status).toBe(200);
      expect((await request("POST", `/incidents/${auto.id}/actions`, s.secondary, action("CALL_119"))).status).toBe(200);
      expect(await incidentOf(auto.id)).toMatchObject({ status: "RESOLVED", outcome: null, outcomeBy: null, outcomeAt: null });
    });
  });

  // ── 보고서 승인 조건 ─────────────────────────────────────────────────────
  describe("보고서 승인 (#141의 409 REPORT_OUTCOME_REQUIRED)", () => {
    it("결과 분류가 없는 사건 보고서는 409이고, 이 API로 저장한 뒤에는 승인된다", async () => {
      const s = await setup();
      const incident = await closedIncident(s.recipient.id);
      // 보고서 행은 직접 넣습니다(사건 보고서 생성은 #159).
      const [report] = await db
        .insert(reports)
        .values({
          type: "INCIDENT",
          recipientId: s.recipient.id,
          incidentId: incident.id,
          reportDate: null,
          status: "PENDING_REVIEW",
          content: { summary: { text: "가상 요약", source: "AI" } },
          aiStatus: "OK",
          modelName: "test-model",
          promptVersion: "test",
          generationMs: 0,
          hasAnomaly: false,
          isTest: true,
          isAgencyPreviewChecked: true,
          isGuardianPreviewChecked: true,
        })
        .returning();
      const before = await request("POST", `/reports/${report!.id}/approval`, s.social);
      expect(before.status).toBe(409);
      expect(before.body.error?.code).toBe("REPORT_OUTCOME_REQUIRED");

      expect((await put(incident.id, s.primary, { outcome: "REAL_FALL", falseAlarmReason: null })).status).toBe(200);
      const after = await request("POST", `/reports/${report!.id}/approval`, s.social);
      expect(after.status, after.raw).toBe(200);
      expect(after.body.data).toMatchObject({ id: report!.id, status: "APPROVED" });
    });
  });
});

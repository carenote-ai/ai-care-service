import { randomBytes, randomUUID } from "node:crypto";
import { IncidentReportContent, idempotencyKey, ReportDetail, ReportListItem, ReportRegenerationResponse, TimelineEntry, TimelineNoteCreateResponse } from "@ai-care/contracts";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createMockLlm } from "@ai-care/shared/documents";
import { createEnvelope, createOutbox, processQueueMessage, type Outbox } from "@ai-care/shared/queue";
import { createReportGenerateHandler, mockIncidentReportResponder } from "@ai-care/shared/reports";
import { buildApp } from "../app.js";
import { countSupplementRequests } from "../users/summary.repository.js";

// 이슈 #178 완료 조건(타임라인 메모, 사건 보고서 반려·보완)을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다.
// 사건·조치는 행을 직접 넣어 만들고(다른 이슈의 일을 앞당기지 않음), 사람·글은 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const DETECTED = new Date("2026-12-09T01:00:00Z");
const ACTED = new Date("2026-12-09T01:02:30Z");

const { agencies, incidentActions, incidentNotes, incidents, notifications, outboxMessages, recipientAssignments, recipients, reportRevisions, reports, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type User = typeof users.$inferSelect;
type Handler = Parameters<typeof processQueueMessage>[0]["handler"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string };
}

describe.skipIf(!TEST_DB_URL)("타임라인 메모와 사건 보고서 반려·보완 (#178)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: Outbox;
  let app: FastifyInstance;
  let agencyId: string;
  const logLines: string[] = [];
  const logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });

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
    outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger });
    const [agency] = await db.insert(agencies).values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" }).returning();
    agencyId = agency!.id;
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      incidents: { db, config, jwtSecret: SECRET, cipher, logger },
      reports: { db, outbox, jwtSecret: SECRET, logger },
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

  async function makeUser(role: Role): Promise<User> {
    const [user] = await db
      .insert(users)
      .values({ role, loginId: `u${randomBytes(6).toString("hex")}`, passwordHash: "x", name: `가상사용자${randomBytes(2).toString("hex")}`, agencyId, status: "ACTIVE", phoneEnc: "enc:phone", termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    return user!;
  }

  /**
   * 대상자 1명, 사회복지사 2명(검토자, 조치한 사람이 될 수도 있는 다른 사회복지사), 생활지원사 2명, 끝난 낙상 사건 1건과 조치.
   * `actor`가 조치한 담당자입니다. 그 앞에 다른 생활지원사의 "다음 담당자에게 알림"을 넣어, 그것은 조치로 세지 않는지 봅니다.
   */
  async function setup(options: { actorRole?: "CARE_WORKER" | "SOCIAL_WORKER"; hasAction?: boolean } = {}) {
    const [recipient] = await db
      .insert(recipients)
      .values({ agencyId, name: "가상대상자김순자", recipientCode: `TEST-${randomBytes(4).toString("hex")}`, birthDate: "1940-01-01", gender: "여", addressRegion: "가상시 가상구 가상동", addressDetailEnc: "enc:a", phoneEnc: "enc:p", careGroup: "INTENSIVE", benefitType: "BASIC", isSpecializedSupport: false, serviceStartDate: "2026-01-01", emergencyContactsEnc: "enc:e", sleepStart: "22:00", sleepEnd: "06:00", status: "ACTIVE", isGuardianAlertEnabled: true } as typeof recipients.$inferInsert)
      .returning();
    const [reviewer, otherSocial, careWorker, passer] = [await makeUser("SOCIAL_WORKER"), await makeUser("SOCIAL_WORKER"), await makeUser("CARE_WORKER"), await makeUser("CARE_WORKER")];
    for (const user of [reviewer, otherSocial, careWorker, passer]) await db.insert(recipientAssignments).values({ recipientId: recipient!.id, userId: user.id });
    const actor = options.actorRole === "SOCIAL_WORKER" ? otherSocial : careWorker;
    const [incident] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-${randomUUID().slice(0, 12)}`,
        recipientId: recipient!.id,
        type: "FALL",
        status: "RESOLVED",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: "trace-incident",
        sourceEventId: randomUUID(),
        detectedAt: DETECTED,
        receivedAt: DETECTED,
        closedAt: ACTED,
        closedBy: actor.id,
        closeMethod: "VISIT",
      })
      .returning();
    await db.insert(incidentActions).values({ incidentId: incident!.id, userId: passer.id, actionType: "ESCALATE_CHAIN", closeMethod: null, clientRequestId: randomUUID(), actedAt: new Date(ACTED.getTime() - 60_000) });
    if (options.hasAction !== false) {
      await db.insert(incidentActions).values({ incidentId: incident!.id, userId: actor.id, actionType: "ON_SITE", closeMethod: "VISIT", clientRequestId: randomUUID(), actedAt: ACTED });
    }
    return { recipient: recipient!, incident: incident!, reviewer, otherSocial, careWorker, passer, actor };
  }

  async function request(method: "GET" | "POST", path: string, user: User, body?: unknown) {
    const { token } = issueAccessToken({ userId: user.id, role: user.role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min });
    const res = await app.inject({ method, url: `/api/v1${path}`, headers: { authorization: `Bearer ${token}` }, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: res.statusCode, body: res.json() as Body };
  }

  const reportOf = async (id: string) => (await db.select().from(reports).where(eq(reports.id, id)))[0]!;
  const noticesOf = async (userId: string) => (await db.select().from(notifications).where(eq(notifications.userId, userId))).map((row) => row.type);
  const generateMessages = async (incidentId: string) =>
    (await db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "REPORT_GENERATE"))).filter((row) => JSON.stringify(row.envelope).includes(incidentId));

  /** 아웃박스의 사건 보고서 생성 메시지를 워커처럼 처리합니다. */
  async function generate(incidentId: string) {
    const [message] = (await generateMessages(incidentId)).slice(-1);
    const handler = createReportGenerateHandler({ db, llm: createMockLlm({ INCIDENT_REPORT: mockIncidentReportResponder }), generateRetryCount: config.report.generate_retry_count, fall: config.fall, logger });
    return processQueueMessage(
      { db, sqs: { delete: async () => undefined }, queue: "REPORT", handler: handler as Handler, logger },
      { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(message!.envelope), receiveCount: 1 },
    );
  }

  /** 검토 대기인 사건 보고서 1건(판 1). 생성 처리기로 만들어 실제 본문 모양을 씁니다. */
  async function pendingReport(w: Awaited<ReturnType<typeof setup>>) {
    await outbox.transaction(async (ctx) => {
      await ctx.enqueue({
        queue: "REPORT",
        message: createEnvelope({
          type: "REPORT_GENERATE",
          idempotencyKey: idempotencyKey.reportGenerateIncident(w.incident.id, 1),
          traceId: "trace-report",
          incidentId: w.incident.id,
          payload: { reportType: "INCIDENT", incidentId: w.incident.id, revision: 1 },
        }),
      });
    });
    expect(await generate(w.incident.id)).toBe("PROCESSED");
    const [report] = await db.select().from(reports).where(eq(reports.incidentId, w.incident.id));
    expect(report).toMatchObject({ status: "PENDING_REVIEW", revision: 1 });
    return report!;
  }

  describe("타임라인 메모 (F-INC-06)", () => {
    it("메모는 [입력]으로 시간순 타임라인에 들어가고, 자동 기록은 [자동]이다", async () => {
      const w = await setup();
      const res = await request("POST", `/incidents/${w.incident.id}/timeline-notes`, w.careWorker, { text: " 전화, 미수신 ", notedAt: "2026-12-09T10:01:00+09:00" });
      expect(res.status).toBe(201);
      expect(TimelineNoteCreateResponse.parse(res.body.data)).toEqual({ at: "2026-12-09T01:01:00.000Z", kind: "NOTE", source: "INPUT", detail: { text: "전화, 미수신" } });

      const timeline = (await request("GET", `/incidents/${w.incident.id}/timeline`, w.careWorker)).body.data as unknown[];
      const entries = timeline.map((entry) => TimelineEntry.parse(entry));
      expect(entries.map((entry) => `${entry.kind}:${entry.source}`)).toEqual(["DETECTED:AUTO", "NOTE:INPUT", "ACTION:AUTO", "ACTION:AUTO", "CLOSED:AUTO"]);
      expect(entries.find((entry) => entry.kind === "NOTE")!.detail).toEqual({ text: "전화, 미수신" });
      // 메모 글은 로그에 남지 않습니다.
      expect(logLines.join("\n")).not.toContain("미수신");
    });

    it("시각을 보내지 않으면 서버 시각이고, 감지 전이거나 앞날이면 400이다", async () => {
      const w = await setup();
      const now = await request("POST", `/incidents/${w.incident.id}/timeline-notes`, w.reviewer, { text: "방문 예정" });
      expect(now.status).toBe(201);
      expect(Math.abs(new Date(now.body.data.at).getTime() - Date.now())).toBeLessThan(60_000);
      for (const notedAt of ["2026-12-09T09:59:00+09:00", new Date(Date.now() + 3_600_000).toISOString()]) {
        const res = await request("POST", `/incidents/${w.incident.id}/timeline-notes`, w.reviewer, { text: "메모", notedAt });
        expect(res.status).toBe(400);
        expect(res.body.error?.code).toBe("VALIDATION_FAILED");
      }
      expect(await db.select().from(incidentNotes).where(eq(incidentNotes.incidentId, w.incident.id))).toHaveLength(1);
    });

    it("배정되지 않은 담당자·관리자·보호자는 메모를 더할 수 없다", async () => {
      const w = await setup();
      const stranger = await makeUser("CARE_WORKER");
      const notAssigned = await request("POST", `/incidents/${w.incident.id}/timeline-notes`, stranger, { text: "메모" });
      expect(notAssigned.status).toBe(403);
      expect(notAssigned.body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
      for (const role of ["ADMIN", "GUARDIAN"] as const) {
        expect((await request("POST", `/incidents/${w.incident.id}/timeline-notes`, await makeUser(role), { text: "메모" })).status).toBe(403);
      }
      expect((await request("POST", `/incidents/${randomUUID()}/timeline-notes`, w.careWorker, { text: "메모" })).status).toBe(404);
      expect((await request("POST", `/incidents/${w.incident.id}/timeline-notes`, w.careWorker, { text: "   " })).status).toBe(400);
      expect(await db.select().from(incidentNotes).where(eq(incidentNotes.incidentId, w.incident.id))).toHaveLength(0);
    });
  });

  describe("사건 보고서 반려·보완 (F-RPT-06 끝, G-96)", () => {
    it("사유 없이 반려하면 422이고, 반려하면 REJECTED가 되어 조치한 담당자에게만 REPORT_REJECTED가 간다", async () => {
      const w = await setup();
      const report = await pendingReport(w);
      for (const body of [{}, { reason: "  " }]) {
        const res = await request("POST", `/reports/${report.id}/rejection`, w.reviewer, body);
        expect(res.status).toBe(422);
        expect(res.body.error?.code).toBe("REJECTION_REASON_REQUIRED");
      }
      const res = await request("POST", `/reports/${report.id}/rejection`, w.reviewer, { reason: "이송 병원을 적어 주세요." });
      expect(res.status).toBe(200);
      expect(res.body.data.status).toBe("REJECTED");
      expect((await reportOf(report.id)).status).toBe("REJECTED");
      expect(await noticesOf(w.actor.id)).toEqual(["REPORT_REJECTED"]);
      expect(await noticesOf(w.passer.id)).toEqual([]);
      // 사건 보고서에는 누락 항목 정리를 돌리지 않습니다.
      const analyze = (await db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "REPORT_REJECTION_ANALYZE"))).filter((row) => JSON.stringify(row.envelope).includes(report.id));
      expect(analyze).toHaveLength(0);
    });

    it("조치한 담당자가 사회복지사여도 보완 요청 목록(ST-070)에 그 건이 보이고, 다른 담당자에게는 보이지 않는다", async () => {
      const w = await setup({ actorRole: "SOCIAL_WORKER" });
      const report = await pendingReport(w);
      await request("POST", `/reports/${report.id}/rejection`, w.reviewer, { reason: "원인을 적어 주세요." });
      const mine = await request("GET", "/reports?supplement=true", w.otherSocial);
      expect(mine.status).toBe(200);
      expect((mine.body.data as unknown[]).map((row) => ReportListItem.parse(row))).toMatchObject([{ id: report.id, type: "INCIDENT", status: "REJECTED", rejection: { missingItemCount: null } }]);
      for (const user of [w.reviewer, w.careWorker, w.passer]) {
        expect(((await request("GET", "/reports?supplement=true", user)).body.data as Array<{ id: string }>).map((row) => row.id)).not.toContain(report.id);
      }
      const detail = ReportDetail.parse((await request("GET", `/reports/${report.id}`, w.otherSocial)).body.data);
      expect(detail.rejection).toMatchObject({ reason: "원인을 적어 주세요.", rejectedByName: w.reviewer.name, missingItems: null });
    });

    it("메모와 입력 칸으로 보완 완료하면 새 판이 PENDING_REVIEW로 그 값을 담고, 이전 판이 남으며, 조치한 담당자가 아니면 403이다", async () => {
      const w = await setup();
      const report = await pendingReport(w);
      await request("POST", `/reports/${report.id}/rejection`, w.reviewer, { reason: "보호자 연락 결과를 적어 주세요." });

      const supplement = { cause: "욕실 바닥 물기", hospital: "가상병원", guardianContactResult: "딸과 통화, 010-1111-2222", plan: "욕실 미끄럼 방지 매트 설치" };
      for (const user of [w.reviewer, w.passer]) {
        const denied = await request("POST", `/reports/${report.id}/regeneration`, user, { supplement });
        expect(denied.status).toBe(403);
        expect(denied.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      }
      expect((await reportOf(report.id)).status).toBe("REJECTED");

      expect((await request("POST", `/incidents/${w.incident.id}/timeline-notes`, w.actor, { text: "보호자에게 병원 이송 알림", notedAt: "2026-12-09T10:05:00+09:00" })).status).toBe(201);
      const res = await request("POST", `/reports/${report.id}/regeneration`, w.actor, { supplement });
      expect(res.status).toBe(200);
      expect(ReportRegenerationResponse.parse(res.body.data)).toMatchObject({ status: "GENERATING", revision: 2 });
      expect((await request("POST", `/reports/${report.id}/regeneration`, w.actor, { supplement })).status).toBe(409);
      // 큐 메시지에는 ID만 싣고 입력 칸 글은 싣지 않습니다(규약 6-1).
      expect(JSON.stringify((await generateMessages(w.incident.id)).map((row) => row.envelope))).not.toContain("가상병원");

      expect(await generate(w.incident.id)).toBe("PROCESSED");
      const after = await reportOf(report.id);
      expect(after).toMatchObject({ status: "PENDING_REVIEW", revision: 2 });
      const content = IncidentReportContent.parse(after.content);
      expect(content.accident).toMatchObject({ cause: "욕실 바닥 물기", hospital: "가상병원", plan: { text: "욕실 미끄럼 방지 매트 설치", source: "INPUT" } });
      expect(content.summary.why).toBe("욕실 바닥 물기");
      // 사람이 쓴 글은 전화번호를 지우고 넣습니다.
      expect(content.accident.guardianContactResult).toContain("딸과 통화");
      expect(JSON.stringify(content)).not.toContain("010-1111-2222");
      expect(content.accident.timeline).toContainEqual({ at: "2026-12-09T10:05:00+09:00", text: "메모 · 보호자에게 병원 이송 알림" });
      const revisions = await db.select().from(reportRevisions).where(eq(reportRevisions.reportId, report.id));
      expect(revisions.map((row) => `${row.revision}:${row.reason}`).sort()).toEqual(["1:GENERATED", "1:REJECTED", "2:GENERATED"]);
      expect(logLines.join("\n")).not.toMatch(/가상병원|욕실 바닥/);
    });

    it("보완 완료에서 입력 칸은 모두 선택이고, 반려된 사건 보고서가 아닌 요청에 supplement를 실으면 400이다", async () => {
      const w = await setup();
      const report = await pendingReport(w);
      // 검토 대기 보고서의 다시 생성(F-RPT-10)에는 supplement를 받지 않습니다.
      const redo = await request("POST", `/reports/${report.id}/regeneration`, w.reviewer, { supplement: { cause: "x" } });
      expect(redo.status).toBe(400);
      expect(redo.body.error?.code).toBe("VALIDATION_FAILED");
      await request("POST", `/reports/${report.id}/rejection`, w.reviewer, { reason: "메모를 더해 주세요." });
      const res = await request("POST", `/reports/${report.id}/regeneration`, w.actor, {});
      expect(res.status).toBe(200);
      expect(await generate(w.incident.id)).toBe("PROCESSED");
      const content = IncidentReportContent.parse((await reportOf(report.id)).content);
      expect(content.accident).toMatchObject({ cause: null, hospital: null, guardianContactResult: null });
    });

    it("조치한 담당자가 없으면(다음 담당자에게 알림만 있음) 반려할 수 없다", async () => {
      const w = await setup({ hasAction: false });
      const report = await pendingReport(w);
      const res = await request("POST", `/reports/${report.id}/rejection`, w.reviewer, { reason: "사유" });
      expect(res.status).toBe(409);
      expect((await reportOf(report.id)).status).toBe("PENDING_REVIEW");
    });

    it("조치한 담당자가 그 대상자 배정에서 빠졌으면 반려할 수 없다", async () => {
      const w = await setup();
      const report = await pendingReport(w);
      await db.delete(recipientAssignments).where(and(eq(recipientAssignments.recipientId, w.recipient.id), eq(recipientAssignments.userId, w.actor.id)));
      const res = await request("POST", `/reports/${report.id}/rejection`, w.reviewer, { reason: "사유" });
      expect(res.status).toBe(409);
      expect((await reportOf(report.id)).status).toBe("PENDING_REVIEW");
      expect(await noticesOf(w.actor.id)).not.toContain("REPORT_REJECTED");
    });

    it("홈의 보완 요청 수에 반려된 사건 보고서가 조치한 담당자에게만 들어간다", async () => {
      const w = await setup();
      const report = await pendingReport(w);
      expect(await countSupplementRequests(db, w.actor.id)).toBe(0);
      expect((await request("POST", `/reports/${report.id}/rejection`, w.reviewer, { reason: "사유" })).status).toBe(200);
      expect(await countSupplementRequests(db, w.actor.id)).toBe(1);
      expect(await countSupplementRequests(db, w.passer.id)).toBe(0);
    });
  });
});

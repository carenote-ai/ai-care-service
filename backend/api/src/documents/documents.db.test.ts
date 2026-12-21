import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger, issueAccessToken, loadConfig, type Logger } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createDocumentExtractHandler, createFailingLlm, createMemoryDocumentStorage, createMockLlm, mockDocumentExtractResponder } from "@ai-care/shared/documents";
import { createOutbox, processQueueMessage } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";

// 이슈 #152 중간발표 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 업로드 → 큐 → 워커 처리(가짜 LLM) → 조회 → 확인 완료까지 한 흐름으로 보고, 거부·권한·확정 전 기록의 노출도 함께 봅니다. 사람·번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const EVAL = new URL("../../../../eval/", import.meta.url);
const evalPdf = (id: string) => new Uint8Array(readFileSync(new URL(`inputs/${id}.pdf`, EVAL)));

const { agencies, documents, outboxMessages, recipientAssignments, recipients, users, visitLogs } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** 글자가 든 최소 PDF(쪽 수 지정). 상호 참조표를 계산해 넣습니다. */
function textPdf(pages: number): Uint8Array {
  const kids = Array.from({ length: pages }, (_, i) => `${4 + i * 2} 0 R`).join(" ");
  const objects = ["<</Type/Catalog/Pages 2 0 R>>", `<</Type/Pages/Kids[${kids}]/Count ${pages}>>`, "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"];
  for (let i = 0; i < pages; i += 1) {
    const content = `BT /F1 12 Tf 20 100 Td (page ${i + 1}) Tj ET`;
    objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Font<</F1 3 0 R>>>>/Contents ${5 + i * 2} 0 R>>`);
    objects.push(`<</Length ${content.length}>>\nstream\n${content}\nendstream`);
  }
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<</Root 1 0 R/Size ${objects.length + 1}>>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out);
}

const IMAGE_ONLY_PDF = new TextEncoder().encode(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R/Size 4>>\n%%EOF",
);

describe.skipIf(!TEST_DB_URL)("PDF 업로드·추출·확인 완료 (#152 중간발표)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let recipientId: string;
  let otherRecipientId: string;
  let writer: { id: string; token: string };
  let otherWriter: { id: string; token: string };
  let social: { id: string; token: string };
  let outsideSocial: { id: string; token: string };
  let guardian: { id: string; token: string };
  const sent: { queue: string; body: string }[] = [];
  const storage = createMemoryDocumentStorage();
  const logLines: string[] = [];
  const logger: Logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });

  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role, name: string, agencyId: string) {
    const [user] = await db
      .insert(users)
      .values({ loginId: `u-${randomUUID()}`, passwordHash: "argon2id$test", name, phoneEnc: "test-only", role, status: "ACTIVE", agencyId, termsVersion: "v1", termsAgreedAt: new Date() })
      .returning();
    return { id: user!.id, token: tokenOf(user!.id, role) };
  }

  async function makeRecipient(agencyId: string, code: string, name: string) {
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: code,
        name,
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "서울특별시 종로구 가상동",
        addressDetailEnc: "test-only",
        phoneEnc: "test-only",
        agencyId,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: "test-only",
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    return row!.id;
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
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    const agencyId = agency!.id;
    writer = await makeUser("CARE_WORKER", "가상지원사A", agencyId);
    otherWriter = await makeUser("CARE_WORKER", "가상지원사B", agencyId);
    social = await makeUser("SOCIAL_WORKER", "가상복지사", agencyId);
    outsideSocial = await makeUser("SOCIAL_WORKER", "가상복지사2", agencyId);
    guardian = await makeUser("GUARDIAN", "가상보호자", agencyId);
    recipientId = await makeRecipient(agencyId, "TEST-S01", "가상대상자01");
    otherRecipientId = await makeRecipient(agencyId, "TEST-S99", "가상대상자99");
    await db.insert(recipientAssignments).values([
      { recipientId, userId: writer.id },
      { recipientId, userId: otherWriter.id },
      { recipientId, userId: social.id },
      { recipientId: otherRecipientId, userId: outsideSocial.id },
    ]);
    const outbox = createOutbox({ db, sqs: { send: async (queue, body) => void sent.push({ queue, body }) }, config: config.outbox, logger });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      documents: { db, outbox, config, storage, logger, jwtSecret: SECRET },
      visitLogs: { db, logger, backdateDays: 7, jwtSecret: SECRET },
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

  // ── 호출 도우미 ─────────────────────────────────────────────────────────

  async function post(token: string, bytes: Uint8Array, recipient: string | null, filename = "doc.pdf") {
    const form = new FormData();
    if (recipient !== null) form.append("recipientId", recipient);
    form.append("file", new Blob([bytes], { type: "application/pdf" }), filename);
    const response = new Response(form);
    const payload = Buffer.from(await response.arrayBuffer());
    const result = await app.inject({
      method: "POST",
      url: "/api/v1/documents",
      headers: { authorization: `Bearer ${token}`, "content-type": response.headers.get("content-type") ?? "" },
      payload,
    });
    return { status: result.statusCode, body: result.json<Body>() };
  }

  const get = async (token: string, documentId: string) => {
    const response = await app.inject({ method: "GET", url: `/api/v1/documents/${documentId}`, headers: { authorization: `Bearer ${token}` } });
    return { status: response.statusCode, body: response.json<Body>() };
  };
  const confirm = async (token: string, visitLogId: string) => {
    const response = await app.inject({ method: "POST", url: `/api/v1/visit-logs/${visitLogId}/confirmation`, headers: { authorization: `Bearer ${token}` } });
    return { status: response.statusCode, body: response.json<Body>() };
  };

  /** 아웃박스가 보낸 마지막 `DOCUMENT_EXTRACT` 메시지를 워커 처리기로 처리합니다. */
  async function runWorker(llm: Parameters<typeof createDocumentExtractHandler>[0]["llm"]) {
    const last = [...sent].reverse().find((item) => item.body.includes('"DOCUMENT_EXTRACT"'));
    expect(last?.queue).toBe("REPORT");
    return processQueueMessage(
      { db, sqs: { delete: async () => undefined }, queue: "REPORT", handler: createDocumentExtractHandler({ db, storage, llm, logger, outbox: { publishNow: async () => undefined } }), logger },
      { sqsMessageId: randomUUID(), receiptHandle: "h", body: last!.body, receiveCount: 1 },
    );
  }
  const mock = () => createMockLlm({ DOCUMENT_EXTRACT: mockDocumentExtractResponder });

  // ── 업로드 ────────────────────────────────────────────────────────────

  it("업로드하면 202, 문서 행과 보고서 큐 메시지가 생기고 경로에 개인정보가 없다", async () => {
    const before = sent.length;
    const { status, body } = await post(writer.token, evalPdf("N01"), recipientId, "N01.pdf");
    expect(status).toBe(202);
    expect(Object.keys(body.data).sort()).toEqual(["documentId", "status"]);
    expect(body.data.status).toBe("UPLOADED");
    const [doc] = await db.select().from(documents).where(eq(documents.id, body.data.documentId));
    expect(doc).toMatchObject({ status: "UPLOADED", recipientId, uploadedBy: writer.id, pageCount: 1 });
    expect(doc?.storageKey).toBe(`documents/${body.data.documentId}/original.pdf`);
    expect(doc?.storageKey).not.toMatch(/TEST-S01|가상|N01/);
    const outbox = await db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "DOCUMENT_EXTRACT"));
    expect(outbox.find((row) => (row.envelope as { payload: { documentId: string } }).payload.documentId === body.data.documentId)).toMatchObject({ queue: "REPORT" });
    expect(sent.length).toBe(before + 1);
    expect(sent[before]?.queue).toBe("REPORT");
    expect(JSON.parse(sent[before]!.body)).toMatchObject({ type: "DOCUMENT_EXTRACT", idempotencyKey: `DOCUMENT_EXTRACT:${body.data.documentId}`, payload: { documentId: body.data.documentId } });
  });

  it("PDF가 아닌 파일은 400이고 아무것도 저장하지 않는다", async () => {
    const keysBefore = storage.keys().length;
    const text = await post(writer.token, new TextEncoder().encode("그냥 글입니다"), recipientId, "memo.txt");
    expect(text.status).toBe(400);
    expect(text.body.error).toMatchObject({ code: "DOCUMENT_TYPE_NOT_ALLOWED", details: { reason: "NOT_PDF" } });
    // 확장자가 .pdf여도 파일 머리가 PDF가 아니면 거절합니다.
    const fake = await post(writer.token, new TextEncoder().encode("그냥 글입니다"), recipientId, "fake.pdf");
    expect(fake.body.error?.details).toEqual({ reason: "NOT_PDF" });
    // 내용이 PDF여도 확장자가 .pdf가 아니면 거절합니다.
    const renamed = await post(writer.token, evalPdf("N01"), recipientId, "N01.png");
    expect(renamed.body.error).toMatchObject({ code: "DOCUMENT_TYPE_NOT_ALLOWED", details: { reason: "NOT_PDF" } });
    expect(storage.keys().length).toBe(keysBefore);
  });

  it("이미지 PDF(글자 없음)는 400 DOCUMENT_NO_TEXT다", async () => {
    const { status, body } = await post(writer.token, IMAGE_ONLY_PDF, recipientId);
    expect(status).toBe(400);
    expect(body.error?.code).toBe("DOCUMENT_NO_TEXT");
  });

  it("크기와 쪽수가 한도를 넘으면 400이다", async () => {
    const limitPages = config.upload.pdf_max_pages;
    const many = await post(writer.token, textPdf(limitPages + 1), recipientId);
    expect(many.status).toBe(400);
    expect(many.body.error).toMatchObject({ code: "DOCUMENT_TYPE_NOT_ALLOWED", details: { reason: "TOO_MANY_PAGES" } });
    const edge = await post(writer.token, textPdf(limitPages), recipientId);
    expect(edge.status).toBe(202);

    const big = new Uint8Array(config.upload.pdf_max_mb * 1024 * 1024 + 10);
    big.set(evalPdf("N01").subarray(0, 8));
    const large = await post(writer.token, big, recipientId);
    expect(large.status).toBe(400);
    expect(large.body.error).toMatchObject({ code: "DOCUMENT_TYPE_NOT_ALLOWED", details: { reason: "TOO_LARGE" } });
  });

  it("파일이나 대상자 ID가 없으면 400 VALIDATION_FAILED다", async () => {
    const noRecipient = await post(writer.token, evalPdf("N01"), null);
    expect(noRecipient.body.error).toMatchObject({ code: "VALIDATION_FAILED", details: { fields: [{ field: "recipientId" }] } });
    const response = await app.inject({ method: "POST", url: "/api/v1/documents", headers: { authorization: `Bearer ${writer.token}` }, payload: {} });
    expect(response.statusCode).toBe(400);
  });

  it("배정되지 않은 대상자에게는 올릴 수 없고, 생활지원사가 아니면 403이다", async () => {
    expect((await post(writer.token, evalPdf("N01"), otherRecipientId)).body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
    expect((await post(social.token, evalPdf("N01"), recipientId)).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    expect((await post(guardian.token, evalPdf("N01"), recipientId)).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    const anonymous = await app.inject({ method: "POST", url: "/api/v1/documents", payload: {} });
    expect(anonymous.statusCode).toBe(401);
  });

  // ── 추출과 조회 ─────────────────────────────────────────────────────────

  it("N01: 워커가 처리하면 EXTRACTED이고 조회 응답은 서버가 채운 이름과 review를 준다", async () => {
    const { body } = await post(writer.token, evalPdf("N01"), recipientId, "N01.pdf");
    const documentId = body.data.documentId as string;
    expect(await runWorker(mock())).toBe("PROCESSED");

    const mine = await get(writer.token, documentId);
    expect(mine.status).toBe(200);
    expect(Object.keys(mine.body.data).sort()).toEqual(["documentId", "extractedText", "failReason", "fields", "review", "status", "visitLogId"]);
    expect(mine.body.data).toMatchObject({
      status: "EXTRACTED",
      failReason: null,
      review: { missing: [], ambiguous: [], isRecipientCodeMismatch: false },
      fields: { recipientCode: "TEST-S01", recipientName: "가상대상자01", careWorkerName: "가상지원사A", visitDate: "2026-12-01", health: "GOOD", mealCount: 2 },
    });
    expect(mine.body.data.extractedText).toContain("건강 컨디션");
    // 응답에 대상자의 주소·전화·생년월일 같은 칸이 없습니다(허용 목록).
    expect(JSON.stringify(mine.body.data)).not.toMatch(/addressDetail|phone|birthDate|가상동|test-only/);

    const [log] = await db.select().from(visitLogs).where(eq(visitLogs.documentId, documentId));
    expect(mine.body.data.visitLogId).toBe(log?.id);
    expect(log).toMatchObject({ status: "DRAFT", source: "PDF", confirmedAt: null });
    expect(log?.extractedValues).toMatchObject({ health: "GOOD" });
  });

  it("조회는 올린 본인과 배정된 사회복지사만 할 수 있다", async () => {
    const { body } = await post(writer.token, evalPdf("N01"), recipientId);
    const documentId = body.data.documentId as string;
    expect((await get(writer.token, documentId)).status).toBe(200);
    expect((await get(social.token, documentId)).status).toBe(200);
    // 같은 대상자에 배정된 다른 생활지원사도 남이 올린 문서는 못 봅니다.
    expect((await get(otherWriter.token, documentId)).body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
    expect((await get(outsideSocial.token, documentId)).body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
    expect((await get(guardian.token, documentId)).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
    expect((await get(writer.token, randomUUID())).body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
    const pending = await get(writer.token, documentId);
    expect(pending.body.data).toMatchObject({ status: "UPLOADED", visitLogId: null, fields: null, review: null, extractedText: null, failReason: null });
  });

  it("LLM이 꺼져 있거나 실패해도 FAILED와 원문 텍스트로 끝나 직접 입력으로 이어진다", async () => {
    for (const llm of [null, createFailingLlm()]) {
      const { body } = await post(writer.token, evalPdf("N02"), recipientId);
      await runWorker(llm);
      const result = await get(writer.token, body.data.documentId);
      expect(result.body.data).toMatchObject({ status: "FAILED", visitLogId: null, fields: null, review: null });
      expect(result.body.data.failReason).toContain("직접 입력");
      expect(result.body.data.extractedText).toContain("TEST-S02");
    }
  });

  it("문서 속 대상자 번호가 선택한 대상자와 다르면 review.isRecipientCodeMismatch가 true다", async () => {
    const { body } = await post(writer.token, evalPdf("N02"), recipientId); // 문서는 TEST-S02
    await runWorker(mock());
    const result = await get(writer.token, body.data.documentId);
    expect(result.body.data.review.isRecipientCodeMismatch).toBe(true);
    expect(result.body.data.fields.recipientCode).toBe("TEST-S01");
  });

  // ── 확인 완료 ───────────────────────────────────────────────────────────

  it("필수 항목이 빈 초안은 확인 완료가 400이고(필드별 사유), 확정 기록에 나오지 않는다", async () => {
    const { body } = await post(writer.token, evalPdf("A02"), recipientId); // 종료 시각·건강이 비어 있음
    await runWorker(mock());
    const detail = (await get(writer.token, body.data.documentId)).body.data;
    expect(detail.review).toMatchObject({ missing: expect.arrayContaining(["endTime", "health"]) });
    const rejected = await confirm(writer.token, detail.visitLogId);
    expect(rejected.status).toBe(400);
    expect(rejected.body.error?.code).toBe("VALIDATION_FAILED");
    const fields = rejected.body.error?.details.fields as { field: string; reason: string }[];
    expect(fields).toEqual(expect.arrayContaining([{ field: "endTime", reason: "REQUIRED" }, { field: "health", reason: "REQUIRED" }]));
    const [log] = await db.select().from(visitLogs).where(eq(visitLogs.id, detail.visitLogId));
    expect(log).toMatchObject({ status: "DRAFT", confirmedAt: null });
    const confirmed = await db.select().from(visitLogs).where(eq(visitLogs.status, "CONFIRMED"));
    expect(confirmed.map((row) => row.id)).not.toContain(detail.visitLogId);
  });

  it("통과하면 CONFIRMED가 되고, 다시 누르면 409이며, 본인이 아니면 403이다", async () => {
    const { body } = await post(writer.token, evalPdf("N01"), recipientId);
    await runWorker(mock());
    const { visitLogId } = (await get(writer.token, body.data.documentId)).body.data as { visitLogId: string };

    expect((await confirm(otherWriter.token, visitLogId)).body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
    expect((await confirm(social.token, visitLogId)).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");

    const done = await confirm(writer.token, visitLogId);
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({ visitLogId, status: "CONFIRMED" });
    // #114가 중복 처리 칸 셋을 더했습니다. 중복이 없으면 모두 null입니다.
    expect(Object.keys(done.body.data).sort()).toEqual(["confirmedAt", "discardedVisitLogId", "duplicateResolution", "status", "supersededVisitLogId", "visitLogId"]);
    expect(done.body.data).toMatchObject({ duplicateResolution: null, supersededVisitLogId: null, discardedVisitLogId: null });
    expect(Date.parse(done.body.data.confirmedAt)).not.toBeNaN();
    const [log] = await db.select().from(visitLogs).where(eq(visitLogs.id, visitLogId));
    expect(log?.status).toBe("CONFIRMED");
    expect(log?.confirmedAt).not.toBeNull();
    // AI 추출값은 확정 뒤에도 남습니다(정확도 측정용).
    expect(log?.extractedValues).toMatchObject({ health: "GOOD" });

    const again = await confirm(writer.token, visitLogId);
    expect(again.status).toBe(409);
  });

  it("동시에 두 번 눌러도 한 번만 확정된다(조건부 업데이트)", async () => {
    const { body } = await post(writer.token, evalPdf("N03"), recipientId);
    await runWorker(mock());
    const { visitLogId } = (await get(writer.token, body.data.documentId)).body.data as { visitLogId: string };
    const results = await Promise.all([confirm(writer.token, visitLogId), confirm(writer.token, visitLogId)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  });

  it("로그에 이름·원문이 남지 않는다", () => {
    const all = logLines.join("\n");
    expect(all).not.toMatch(/가상대상자|가상지원사|건강 컨디션/);
  });
});

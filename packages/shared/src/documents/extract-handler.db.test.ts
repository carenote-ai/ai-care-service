import { idempotencyKey } from "@ai-care/contracts";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateUp } from "../db/migrate.js";
import { documents, notifications, processedMessages, recipients, users, visitLogs } from "../db/schema/index.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { createLogger } from "../logger.js";
import { processQueueMessage } from "../queue/consumer.js";
import { createEnvelope } from "../queue/envelope.js";
import { createRecipient, createUser, testDb, type TestDb } from "../queue/test-fixtures.js";
import { createDocumentExtractHandler } from "./extract-handler.js";
import { createFailingLlm, createMockLlm, createOpenAiLlm, LITELLM_MODEL_HEADER, type LlmClient, type LlmRequest } from "./llm.js";
import { mockDocumentExtractResponder } from "./mock-extractor.js";
import { createMemoryDocumentStorage, documentKeys } from "./storage.js";

// 이슈 #152 중간발표 완료 조건: `LLM_PROVIDER=mock`으로 `eval/inputs/N01.pdf`를 올리면 `EXTRACTED`와 `DRAFT`가 생기고, LLM이 실패하면 `FAILED`와 원문 텍스트로 끝난다.
// LLM 요청 본문에 대상자·생활지원사의 등록 이름이 없다. 시험마다 임시 DB를 만들어 병렬로 안전합니다.

const EVAL = new URL("../../../../eval/", import.meta.url);
const pdf = (id: string) => new Uint8Array(readFileSync(new URL(`inputs/${id}.pdf`, EVAL)));
const logger = createLogger({ service: "test", write: () => undefined });

describe.skipIf(!TEST_DB_URL)("DOCUMENT_EXTRACT 처리 (#152)", () => {
  let tmp: TempDatabase;
  let db: TestDb;
  let recipientId: string;
  let careWorkerId: string;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool);
    db = testDb(tmp.pool);
    const { agency, user } = await createUser(db);
    const recipient = await createRecipient(db, agency.id);
    // PDF 속 이름과 같게 맞춥니다(가상 값). 문서 속 대상자 번호(TEST-S01)도 같게 둡니다.
    await db.update(users).set({ name: "가상지원사A" }).where(eq(users.id, user.id));
    await db.update(recipients).set({ name: "가상대상자01", recipientCode: "TEST-S01" }).where(eq(recipients.id, recipient.id));
    careWorkerId = user.id;
    recipientId = recipient.id;
  });
  afterAll(async () => {
    await tmp?.drop();
  });

  async function upload(id: string, bytes = pdf(id)) {
    const storage = createMemoryDocumentStorage();
    const documentId = randomUUID();
    const storageKey = documentKeys.original(documentId);
    await storage.put(storageKey, bytes, "application/pdf");
    await db.insert(documents).values({ id: documentId, recipientId, uploadedBy: careWorkerId, storageKey, fileSize: bytes.byteLength, status: "UPLOADED" });
    return { storage, documentId };
  }

  async function run(documentId: string, storage: ReturnType<typeof createMemoryDocumentStorage>, llm: LlmClient | null) {
    const handler = createDocumentExtractHandler({ db, storage, llm, logger, outbox: { publishNow: async () => undefined } });
    const message = createEnvelope({ type: "DOCUMENT_EXTRACT", idempotencyKey: idempotencyKey.documentExtract(documentId), traceId: "trace-doc", payload: { documentId } });
    const outcome = await processQueueMessage(
      { db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger },
      { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(message), receiveCount: 1 },
    );
    return { outcome, message };
  }

  const mock = (seen: LlmRequest[] = []) => createMockLlm({ DOCUMENT_EXTRACT: (request) => (seen.push(request), mockDocumentExtractResponder(request)) });

  /**
   * LiteLLM 별칭 하나(`report`)가 실제 모델로 바뀌어 답하는 것을 흉내 낸 OpenAI 형식 클라이언트(#412).
   * 운영 LiteLLM처럼 실제 모델은 헤더 `x-litellm-model-name`에 싣고, 본문 `model`에는 `bodyModel`(기본: 별칭 `report`)을 싣습니다.
   * `headerModel`이 `undefined`면 헤더가 없습니다. `answer`가 `null`이면 HTTP 500으로 실패합니다.
   */
  const routed = (
    headerModel: string | undefined,
    answer: ((request: LlmRequest) => string) | null = mockDocumentExtractResponder,
    bodyModel = "report",
  ) =>
    createOpenAiLlm({
      baseUrl: "http://litellm.test/v1",
      model: "report",
      timeoutSec: 5,
      fetchImpl: (async (_url: string, init: RequestInit) => {
        if (!answer) return new Response("down", { status: 500 });
        const { messages } = JSON.parse(String(init.body)) as { messages: { content: string }[] };
        const content = answer({ task: "DOCUMENT_EXTRACT", system: messages[0]!.content, user: messages[1]!.content });
        return new Response(JSON.stringify({ model: bodyModel, choices: [{ message: { content } }] }), {
          headers: headerModel === undefined ? {} : { [LITELLM_MODEL_HEADER]: headerModel },
        });
      }) as unknown as typeof fetch,
    });
  const modelOf = async (documentId: string) => (await db.select({ modelName: documents.modelName }).from(documents).where(eq(documents.id, documentId)))[0]?.modelName;

  describe("documents.model_name에는 실제로 답한 모델을 남긴다 (#412)", () => {
    it("추출 성공: 응답 헤더 x-litellm-model-name 값을 저장한다", async () => {
      const { storage, documentId } = await upload("N01");
      await run(documentId, storage, routed("bedrock/apac.amazon.nova-lite-v1:0"));
      const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
      expect(doc).toMatchObject({ status: "EXTRACTED", modelName: "bedrock/apac.amazon.nova-lite-v1:0" });
    });

    it("추출 성공: 헤더가 없거나 비어 있으면 설정값(LLM_MODEL)을 저장한다", async () => {
      const first = await upload("N01");
      await run(first.documentId, first.storage, routed(undefined));
      expect(await modelOf(first.documentId)).toBe("report");
      const second = await upload("N01");
      await run(second.documentId, second.storage, routed(""));
      expect(await modelOf(second.documentId)).toBe("report");
    });

    it("추출 성공: 본문에 model이 있어도 헤더가 없으면 설정값을 저장한다(본문 model은 쓰지 않음)", async () => {
      const { storage, documentId } = await upload("N01");
      await run(documentId, storage, routed(undefined, mockDocumentExtractResponder, "qwen2.5:7b"));
      expect(await modelOf(documentId)).toBe("report");
    });

    it("FAILED(형식 오류): 응답은 받았으므로 헤더의 모델을 저장한다", async () => {
      const { storage, documentId } = await upload("N01");
      await run(documentId, storage, routed("hosted_vllm/qwen2.5-7b", () => "{\"record\":1}"));
      const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
      expect(doc).toMatchObject({ status: "FAILED", modelName: "hosted_vllm/qwen2.5-7b" });
    });

    it("FAILED(빈 응답): 두 번 모두 내용이 비어 있어도 응답은 받았으므로 헤더의 모델을 저장한다 (#435)", async () => {
      const { storage, documentId } = await upload("N01");
      await run(documentId, storage, routed("hosted_vllm/qwen2.5-7b", () => ""));
      const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
      expect(doc).toMatchObject({ status: "FAILED", modelName: "hosted_vllm/qwen2.5-7b" });
    });

    it("FAILED(빈 응답, 헤더 없음): 헤더가 없으면 설정값을 저장한다 (#435)", async () => {
      const { storage, documentId } = await upload("N01");
      await run(documentId, storage, routed(undefined, () => ""));
      expect(await modelOf(documentId)).toBe("report");
    });

    it("FAILED(응답 없음): HTTP 오류로 응답을 못 받으면 설정값을 저장한다", async () => {
      const { storage, documentId } = await upload("N01");
      await run(documentId, storage, routed("bedrock/amazon.nova-lite-v1:0", null));
      const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
      expect(doc).toMatchObject({ status: "FAILED", modelName: "report" });
    });

    it("FAILED(LLM 부르기 전): PDF를 못 읽으면 설정값, LLM이 꺼져 있으면 null이다", async () => {
      const broken = new TextEncoder().encode("%PDF-1.4 깨진 파일");
      const first = await upload("N01", broken);
      await run(first.documentId, first.storage, routed("bedrock/amazon.nova-lite-v1:0"));
      const [doc] = await db.select().from(documents).where(eq(documents.id, first.documentId));
      expect(doc).toMatchObject({ status: "FAILED", modelName: "report" });
      const second = await upload("N01", broken);
      await run(second.documentId, second.storage, null);
      expect(await modelOf(second.documentId)).toBeNull();
    });
  });

  it("추출이 끝나면 올린 사람에게 DOCUMENT_EXTRACTED 일반 알림이 한 번 만들어진다: 성공은 기록, 실패는 대상자를 가리킨다 (#98)", async () => {
    const list = () => db.select().from(notifications).where(eq(notifications.type, "DOCUMENT_EXTRACTED"));
    const before = new Set((await list()).map((row) => row.id));
    const added = async () => (await list()).filter((row) => !before.has(row.id));

    const ok = await upload("N01");
    await run(ok.documentId, ok.storage, mock());
    const [log] = await db.select({ id: visitLogs.id }).from(visitLogs).where(eq(visitLogs.documentId, ok.documentId));
    const success = await added();
    expect(success).toEqual([expect.objectContaining({ userId: careWorkerId, channel: "GENERAL", visitLogId: log!.id })]);
    // 같은 문서를 다시 처리해도 늘지 않습니다.
    await run(ok.documentId, ok.storage, mock());
    expect(await added()).toHaveLength(1);

    before.add(success[0]!.id);
    const failed = await upload("N01");
    await run(failed.documentId, failed.storage, null);
    expect(await added()).toEqual([expect.objectContaining({ userId: careWorkerId, recipientId, visitLogId: null })]);
  });

  it("N01을 올리면 EXTRACTED와 DRAFT 기록이 생기고 AI 추출값이 함께 저장된다", async () => {
    const { storage, documentId } = await upload("N01");
    const { outcome } = await run(documentId, storage, mock());
    expect(outcome).toBe("PROCESSED");
    const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
    expect(doc).toMatchObject({ status: "EXTRACTED", pageCount: 1, modelName: "mock", failReason: null, textStorageKey: documentKeys.text(documentId) });
    expect(new TextDecoder().decode(await storage.get(documentKeys.text(documentId)))).toContain("TEST-S01");

    const logs = await db.select().from(visitLogs).where(eq(visitLogs.documentId, documentId));
    expect(logs).toHaveLength(1);
    const log = logs[0]!;
    expect(log).toMatchObject({
      status: "DRAFT",
      source: "PDF",
      recipientId,
      careWorkerId,
      visitDate: "2026-12-01",
      health: "GOOD",
      mealStatus: "CONFIRMED",
      mealCount: 2,
      medication: "TAKEN",
      emotion: "STABLE",
      specialNote: "NONE",
      serviceType: "VISIT",
      confirmedAt: null,
    });
    expect(log.extractedValues).toMatchObject({ health: "GOOD", visitDate: "2026-12-01" });
    expect(log.review).toEqual({ missing: [], ambiguous: [], isRecipientCodeMismatch: false });
    // 이름 칸은 LLM이 채우지 않고 기록에도 두지 않습니다(서버가 응답에서 채움).
    expect(JSON.stringify(log.extractedValues)).not.toContain("가상대상자01");
  });

  it("LLM 요청 본문에 대상자·생활지원사의 등록 이름이 없다", async () => {
    const seen: LlmRequest[] = [];
    const { storage, documentId } = await upload("N03");
    await run(documentId, storage, mock(seen));
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) {
      const body = `${request.system}\n${request.user}`;
      expect(body).not.toContain("가상대상자01");
      expect(body).not.toContain("가상지원사A");
      // 문서에 적힌 다른 이름(N03은 대상자03·지원사C의 기록지)도 "대상자 성명"·"작성자" 칸은 가명으로 바뀝니다.
      expect(body).not.toContain("가상대상자03");
      expect(body).not.toContain("가상지원사C");
    }
    expect(seen[0]!.user).toContain("대상자A");
    expect(seen[0]!.user).toContain("지원사A");
  });

  it("LLM이 실패하면 FAILED와 원문 텍스트로 끝난다(기록은 만들지 않음)", async () => {
    const { storage, documentId } = await upload("N01");
    const { outcome } = await run(documentId, storage, createFailingLlm());
    expect(outcome).toBe("PROCESSED");
    const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
    expect(doc?.status).toBe("FAILED");
    expect(doc?.failReason).toContain("직접 입력");
    expect(doc?.textStorageKey).toBe(documentKeys.text(documentId));
    expect(new TextDecoder().decode(await storage.get(documentKeys.text(documentId)))).toContain("건강 컨디션");
    expect(await db.select().from(visitLogs).where(eq(visitLogs.documentId, documentId))).toHaveLength(0);
  });

  it("LLM이 꺼져 있어도(없음) FAILED와 원문 텍스트로 끝난다", async () => {
    const { storage, documentId } = await upload("N02");
    await run(documentId, storage, null);
    const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
    expect(doc?.status).toBe("FAILED");
    expect(doc?.failReason).toContain("자동 추출을 쓸 수 없습니다");
    expect(doc?.textStorageKey).not.toBeNull();
  });

  it("검증 실패는 한 번 더 요청하고, 그래도 틀리면 FAILED다", async () => {
    let calls = 0;
    const { storage, documentId } = await upload("N01");
    await run(documentId, storage, createMockLlm({ DOCUMENT_EXTRACT: () => (calls++, "{\"record\":1}") }));
    expect(calls).toBe(2);
    const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
    expect(doc?.status).toBe("FAILED");
  });

  it("누락·애매 항목은 값으로 채우지 않고 review에 표시한다 (A02)", async () => {
    const { storage, documentId } = await upload("A02");
    await run(documentId, storage, mock());
    const [log] = await db.select().from(visitLogs).where(eq(visitLogs.documentId, documentId));
    expect(log).toMatchObject({ health: null, endTime: null, mealStatus: null });
    expect(log?.review).toMatchObject({ missing: expect.arrayContaining(["endTime", "health"]), ambiguous: [{ field: "mealStatus" }] });
  });

  it("LLM이 메모·근거 문장에 쓴 가명(대상자A·지원사A)은 저장 전에 등록 이름으로 되돌린다", async () => {
    const { storage, documentId } = await upload("A02");
    const llm = createMockLlm({
      DOCUMENT_EXTRACT: (request) => {
        const output = JSON.parse(mockDocumentExtractResponder(request));
        output.record.memo = "대상자A 어르신이 지원사A와 경로당에 다녀옴";
        output.review.ambiguous = [{ field: "mealStatus", evidence: "대상자A가 식사를 한 듯함 (지원사A 메모)" }];
        return JSON.stringify(output);
      },
    });
    await run(documentId, storage, llm);
    const [log] = await db.select().from(visitLogs).where(eq(visitLogs.documentId, documentId));
    expect(log?.memo).toBe("가상대상자01 어르신이 가상지원사A와 경로당에 다녀옴");
    expect(log?.review).toMatchObject({ ambiguous: [{ field: "mealStatus", evidence: "가상대상자01가 식사를 한 듯함 (가상지원사A 메모)" }] });
    expect(JSON.stringify(log?.extractedValues)).not.toContain("대상자A");
  });

  it("문서 속 대상자 번호가 선택한 대상자와 다르면 경고(isRecipientCodeMismatch)를 단다", async () => {
    const { storage, documentId } = await upload("N02"); // 문서 번호는 TEST-S02, 선택한 대상자는 TEST-S01
    await run(documentId, storage, mock());
    const [log] = await db.select().from(visitLogs).where(eq(visitLogs.documentId, documentId));
    expect(log?.review).toMatchObject({ isRecipientCodeMismatch: true });
  });

  it("같은 메시지가 두 번 와도 기록은 한 건이다(중복 방지 키)", async () => {
    const { storage, documentId } = await upload("N01");
    const first = await run(documentId, storage, mock());
    const handler = createDocumentExtractHandler({ db, storage, llm: mock(), logger, outbox: { publishNow: async () => undefined } });
    const again = await processQueueMessage(
      { db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger },
      { sqsMessageId: randomUUID(), receiptHandle: "h", body: JSON.stringify(first.message), receiveCount: 2 },
    );
    expect(again).toBe("DUPLICATE");
    expect(await db.select().from(visitLogs).where(eq(visitLogs.documentId, documentId))).toHaveLength(1);
    const keys = await db.select().from(processedMessages).where(eq(processedMessages.idempotencyKey, first.message.idempotencyKey));
    expect(keys).toHaveLength(1);
  });

  it("이미 끝난 문서는 건드리지 않는다(조건부 업데이트)", async () => {
    const { storage, documentId } = await upload("N01");
    await db.update(documents).set({ status: "FAILED", failReason: "x" }).where(eq(documents.id, documentId));
    await run(documentId, storage, mock());
    const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
    expect(doc?.status).toBe("FAILED");
    expect(await db.select().from(visitLogs).where(eq(visitLogs.documentId, documentId))).toHaveLength(0);
  });
});

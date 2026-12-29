import { DocumentExtractPayload, VISIT_LOG_SCHEMA_VERSION, type DocumentReview } from "@ai-care/contracts";
import { and, eq, inArray } from "drizzle-orm";
import * as schema from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import type { MessageHandler } from "../queue/consumer.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import { createOutboxContext, type DbExecutor, type Outbox, type OutboxDatabase } from "../queue/outbox.js";
import { extractWithRetry, type ExtractedRecord } from "./extraction.js";
import type { LlmClient } from "./llm.js";
import { readPdfText, readVisiblePdfText, type PdfHiddenTextRule } from "./pdf.js";
import { buildAliases, createPersonalInfoMasker } from "./pseudonymize.js";
import { loadRelatedNames } from "./related-names.js";
import { documentKeys, type DocumentStorage } from "./storage.js";

// `DOCUMENT_EXTRACT` 처리 (명세 04 F-VLOG-03 5~7번, 이슈 #152 중간발표 범위 4번).
// 순서: `EXTRACTING` → `unpdf`로 글자 추출 → 등록된 이름을 가명으로 바꿈 → LLM → `VisitLogFields`로 검증, 실패하면 한 번 더 →
// 성공이면 `visit_logs` `DRAFT`(AI 추출값과 최종값을 함께 저장)와 `EXTRACTED`, 실패면 `FAILED`와 원문 텍스트.
// LLM이 꺼져 있어도 업로드는 `FAILED`와 원문 텍스트로 끝나 직접 입력으로 이어집니다. 끝나면(`EXTRACTED`·`FAILED`) 올린 사람에게 `DOCUMENT_EXTRACTED` 일반 알림을 같은 트랜잭션에서 만듭니다(F-VLOG-03 7번, #98).

const { documents, recipients, users, visitLogs } = schema;

export const FAIL_REASONS = {
  LLM_OFF: "자동 추출을 쓸 수 없습니다. 아래 원문을 보고 직접 입력해 주세요.",
  LLM_ERROR: "자동 추출에 실패했습니다. 아래 원문을 보고 직접 입력해 주세요.",
  INVALID_OUTPUT: "자동 추출 결과를 정리하지 못했습니다. 아래 원문을 보고 직접 입력해 주세요.",
  NO_DATE: "문서에서 날짜를 읽지 못했습니다. 아래 원문을 보고 직접 입력해 주세요.",
  UNREADABLE: "PDF를 읽지 못했습니다. 직접 입력해 주세요.",
  GUARDRAIL: "보안 검사에서 자동 추출을 멈췄습니다. 아래 원문을 보고 직접 입력해 주세요.",
} as const;
export type FailReasonCode = keyof typeof FAIL_REASONS;

export type ExtractOutcome =
  | { kind: "SKIP" }
  | { kind: "FAILED"; documentId: string; reason: FailReasonCode; uploadedBy: string; recipientId: string; pageCount: number | null; hasText: boolean; modelName: string | null }
  | {
      kind: "EXTRACTED";
      documentId: string;
      recipientId: string;
      careWorkerId: string;
      pageCount: number;
      modelName: string;
      record: ExtractedRecord;
      review: DocumentReview;
      visitDate: string;
    };

export interface DocumentExtractDeps {
  db: OutboxDatabase;
  storage: DocumentStorage;
  /** `null`이면 LLM이 꺼진 것으로 보고 `FAILED`와 원문 텍스트로 끝냅니다. */
  llm: LlmClient | null;
  logger: Logger;
  /** 알림의 `PUSH_SEND`를 커밋 뒤 바로 보냅니다. 못 보낸 것은 재발송이 보냅니다. */
  outbox: Pick<Outbox, "publishNow">;
  /**
   * 사람 눈에 안 보이는 글자(흰 글씨·아주 작은 글씨·투명·쪽 밖)를 빼는 기준(보안 SR-03, 입력 가드레일 1층). 설정 `upload.pdf_hidden_*`.
   * 없으면 빼지 않고 모두 뽑습니다(시험용).
   */
  hiddenTextRule?: PdfHiddenTextRule;
}

/** LLM 요청에 들어가는 글에서 이름을 바꾼 뒤에도 이름이 남았는지 보는 마지막 확인과, 요청 본문을 시험이 볼 수 있게 하는 자리는 `llm`입니다. */
export function createDocumentExtractHandler(deps: DocumentExtractDeps): MessageHandler<ExtractOutcome, readonly string[]> {
  const { db, storage, llm, logger, outbox, hiddenTextRule } = deps;

  async function execute(message: Parameters<MessageHandler<ExtractOutcome>["execute"]>[0]): Promise<ExtractOutcome> {
    const payload = DocumentExtractPayload.safeParse(message.payload);
    if (!payload.success) {
      return { kind: "SKIP" };
    }
    const documentId = payload.data.documentId;
    const [row] = await db
      .select({
        status: documents.status,
        storageKey: documents.storageKey,
        recipientId: documents.recipientId,
        uploadedBy: documents.uploadedBy,
        recipientName: recipients.name,
        birthDate: recipients.birthDate,
        addressRegion: recipients.addressRegion,
        careWorkerName: users.name,
      })
      .from(documents)
      .innerJoin(recipients, eq(recipients.id, documents.recipientId))
      .innerJoin(users, eq(users.id, documents.uploadedBy))
      .where(eq(documents.id, documentId))
      .limit(1);
    if (!row || (row.status !== "UPLOADED" && row.status !== "EXTRACTING")) {
      logger.info("처리할 문서가 아니라 건너뜀", { traceId: message.traceId, documentId });
      return { kind: "SKIP" };
    }
    // 조건부 업데이트: 올린 직후(`UPLOADED`)이거나 이전 처리가 도중에 끊겨 다시 받은(`EXTRACTING`) 때만 시작합니다.
    await db
      .update(documents)
      .set({ status: "EXTRACTING" })
      .where(and(eq(documents.id, documentId), inArray(documents.status, ["UPLOADED", "EXTRACTING"])));

    // 저장소를 못 읽는 것은 다시 시도할 일이라 던집니다(메시지가 다시 보임). PDF 안의 문제만 `FAILED`로 끝냅니다.
    const bytes = await storage.get(row.storageKey);
    let text: string;
    let pageCount: number;
    try {
      if (hiddenTextRule) {
        const visible = await readVisiblePdfText(bytes, hiddenTextRule);
        ({ text, pageCount } = visible);
        if (visible.hiddenCharCount > 0) {
          // 숨긴 글자는 원문 텍스트와 LLM 요청에서 모두 뺍니다. 개수만 남기고 글자는 남기지 않습니다(보안 이벤트).
          logger.warn("PDF의 숨긴 글자를 빼고 추출함", { traceId: message.traceId, documentId, hiddenCharCount: visible.hiddenCharCount, stage: "INPUT", decision: "MASK", reason: "PDF_HIDDEN_TEXT" });
        }
      } else {
        ({ text, pageCount } = await readPdfText(bytes));
      }
    } catch {
      // LLM을 부르기 전이라 응답이 없습니다. 설정값(없으면 null)을 남깁니다(이슈 #412).
      return { kind: "FAILED", documentId, uploadedBy: row.uploadedBy, recipientId: row.recipientId, reason: "UNREADABLE", pageCount: null, hasText: false, modelName: llm?.modelName ?? null };
    }
    await storage.put(documentKeys.text(documentId), text, "text/plain; charset=utf-8");
    // `answeredModel`은 LLM 응답의 실제 모델 이름입니다. 응답을 받지 못했으면 설정값(LLM이 꺼졌으면 null)을 남깁니다(이슈 #412).
    const failed = (reason: FailReasonCode, answeredModel: string | null = null): ExtractOutcome => ({
      kind: "FAILED",
      documentId,
      uploadedBy: row.uploadedBy,
      recipientId: row.recipientId,
      reason,
      pageCount,
      hasText: true,
      modelName: answeredModel ?? llm?.modelName ?? null,
    });

    if (!llm) {
      return failed("LLM_OFF");
    }
    const names = await loadRelatedNames(db, row.recipientId);
    const masker = createPersonalInfoMasker(buildAliases({ recipientName: row.recipientName, careWorkerNames: [row.careWorkerName], ...names }), row);
    const pseudonymized = masker.mask(text);
    if (masker.hasNameLeft(pseudonymized)) {
      // 바꾸고도 이름이 남았다면 보내지 않습니다(로그에는 이름을 적지 않음).
      logger.error("이름을 바꾼 뒤에도 이름이 남아 LLM에 보내지 않음", { traceId: message.traceId, documentId });
      return failed("INVALID_OUTPUT");
    }
    const result = await extractWithRetry(llm, pseudonymized);
    if (!result.ok) {
      logger.warn("추출 실패", { traceId: message.traceId, documentId, reason: result.reason });
      return failed(result.reason, result.model);
    }
    // LLM이 메모·근거 문장에 그대로 옮긴 가명(`대상자A`·`지원사A`)과 자리표(`[전화번호1]`)는 저장하기 전에 원래 값으로 되돌립니다(메모는 원문 그대로 둔다는 규칙).
    const { record: extracted, review: extractedReview } = result.output;
    const record = { ...extracted, memo: extracted.memo === null ? null : masker.restore(extracted.memo) };
    const review = { ...extractedReview, ambiguous: extractedReview.ambiguous.map((item) => ({ ...item, evidence: masker.restore(item.evidence) })) };
    if (record.visitDate === null) {
      return failed("NO_DATE", result.model);
    }
    const [recipient] = await db.select({ code: recipients.recipientCode }).from(recipients).where(eq(recipients.id, row.recipientId)).limit(1);
    return {
      kind: "EXTRACTED",
      documentId,
      recipientId: row.recipientId,
      careWorkerId: row.uploadedBy,
      pageCount,
      modelName: result.model,
      record,
      // 문서 속 대상자 번호가 선택한 대상자와 다르면 경고로 올립니다(G-93). 번호를 못 읽었으면 다르다고 보지 않습니다.
      review: { ...review, isRecipientCodeMismatch: record.recipientCode !== null && record.recipientCode !== recipient?.code },
      visitDate: record.visitDate,
    };
  }

  async function commit(tx: DbExecutor, message: Parameters<MessageHandler<ExtractOutcome>["commit"]>[1], outcome: ExtractOutcome): Promise<readonly string[]> {
    if (outcome.kind === "SKIP") {
      return [];
    }
    const ctx = createOutboxContext(tx);
    const notify = async (userId: string, reference: { kind: "visitLog" | "recipient"; id: string }) => {
      await requestGeneralNotification(ctx, { userId, type: "DOCUMENT_EXTRACTED", reference, traceId: message.traceId });
      return ctx.pendingIds;
    };
    // 같은 문서를 다른 처리가 먼저 끝냈으면(바뀐 행 0) 기록을 만들지 않습니다.
    if (outcome.kind === "FAILED") {
      const failedRows = await tx
        .update(documents)
        .set({
          status: "FAILED",
          failReason: FAIL_REASONS[outcome.reason],
          pageCount: outcome.pageCount,
          modelName: outcome.modelName,
          ...(outcome.hasText ? { textStorageKey: documentKeys.text(outcome.documentId) } : {}),
        })
        .where(and(eq(documents.id, outcome.documentId), eq(documents.status, "EXTRACTING")))
        .returning({ id: documents.id });
      return failedRows.length === 0 ? [] : notify(outcome.uploadedBy, { kind: "recipient", id: outcome.recipientId });
    }
    const { record } = outcome;
    const updated = await tx
      .update(documents)
      .set({ status: "EXTRACTED", pageCount: outcome.pageCount, modelName: outcome.modelName, textStorageKey: documentKeys.text(outcome.documentId) })
      .where(and(eq(documents.id, outcome.documentId), eq(documents.status, "EXTRACTING")))
      .returning({ id: documents.id });
    if (updated.length === 0) {
      return [];
    }
    const [visitLog] = await tx.insert(visitLogs).values({
      recipientId: outcome.recipientId,
      careWorkerId: outcome.careWorkerId,
      schemaVersion: VISIT_LOG_SCHEMA_VERSION,
      status: "DRAFT",
      source: "PDF",
      documentId: outcome.documentId,
      visitDate: outcome.visitDate,
      startTime: record.startTime,
      endTime: record.endTime,
      serviceType: record.serviceType,
      health: record.health,
      mealStatus: record.mealStatus,
      mealCount: record.mealCount,
      medication: record.medication,
      emotion: record.emotion,
      specialNote: record.specialNote,
      memo: record.memo,
      temperatureC: record.temperatureC,
      systolicBp: record.systolicBp,
      diastolicBp: record.diastolicBp,
      fallRiskEnv: record.fallRiskEnv,
      fireHeating: record.fireHeating,
      cameraStatus: record.cameraStatus,
      callResult: record.callResult,
      missedCallCount: record.missedCallCount,
      voiceAbnormality: record.voiceAbnormality,
      addressConfirmed: record.addressConfirmed ?? null,
      // AI가 추출한 원래 값(사람이 고치기 전)과 누락·확인 필요 목록을 함께 저장합니다.
      extractedValues: record,
      review: outcome.review,
    }).returning({ id: visitLogs.id });
    return notify(outcome.careWorkerId, { kind: "visitLog", id: visitLog!.id });
  }

  return { execute, commit, afterCommit: async (_message, ids) => outbox.publishNow(ids) };
}

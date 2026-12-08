import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DocumentExtractMessage, idempotencyKey } from "../messages/sqs.js";
import { DocumentDetailResponse, DocumentReview, DocumentUploadResponse, VisitLogConfirmationResponse } from "./index.js";
import { toJsonSchemas } from "../json-schema.js";

const expected = (id: string) => JSON.parse(readFileSync(new URL(`../../../../eval/expected/${id}.json`, import.meta.url), "utf8")) as { record: Record<string, unknown>; review: { missing: string[]; ambiguous: unknown[] } };

describe("문서 API 응답 (F-VLOG-03, 06장 3-7)", () => {
  it("업로드 응답은 문서 ID와 상태를 준다", () => {
    const data = { documentId: randomUUID(), status: "EXTRACTING" };
    expect(DocumentUploadResponse.parse(data)).toEqual(data);
    expect(DocumentUploadResponse.safeParse({ documentId: "doc-1", status: "EXTRACTING" }).success).toBe(false);
    expect(DocumentUploadResponse.safeParse({ documentId: randomUUID(), status: "DONE" }).success).toBe(false);
  });

  it("`eval/expected`의 `review`에 `isRecipientCodeMismatch`만 더하면 `review` 형식이 맞는다", () => {
    for (const id of ["N01", "A01", "A02"]) {
      const { review } = expected(id);
      expect(DocumentReview.safeParse({ ...review, isRecipientCodeMismatch: false }).success, id).toBe(true);
    }
    expect(DocumentReview.safeParse({ missing: [], ambiguous: [] }).success).toBe(false);
    expect(DocumentReview.safeParse({ missing: ["noSuchField"], ambiguous: [], isRecipientCodeMismatch: false }).success).toBe(false);
  });

  it("추출 완료 응답은 기대 JSON의 `record`를 `fields`로 담는다", () => {
    const { record, review } = expected("A02");
    const data = {
      documentId: randomUUID(),
      status: "EXTRACTED",
      visitLogId: randomUUID(),
      fields: record,
      review: { ...review, isRecipientCodeMismatch: false },
      extractedText: "대상자 번호: TEST-S09",
      failReason: null,
    };
    expect(DocumentDetailResponse.parse(data)).toEqual(data);
  });

  it("추출 전·실패 응답은 `fields`·`review`·`visitLogId`가 `null`이고 원문 텍스트만 있을 수 있다", () => {
    const base = { documentId: randomUUID(), visitLogId: null, fields: null, review: null };
    expect(DocumentDetailResponse.safeParse({ ...base, status: "EXTRACTING", extractedText: null, failReason: null }).success).toBe(true);
    expect(DocumentDetailResponse.safeParse({ ...base, status: "FAILED", extractedText: "원문", failReason: "자동 추출에 실패했습니다." }).success).toBe(true);
    expect(DocumentDetailResponse.safeParse({ ...base, status: "FAILED" }).success).toBe(false);
  });

  it("확인 완료 응답은 `CONFIRMED`만 준다", () => {
    const data = { visitLogId: randomUUID(), status: "CONFIRMED", confirmedAt: "2026-12-09T10:00:00+09:00", duplicateResolution: null, supersededVisitLogId: null, discardedVisitLogId: null };
    expect(VisitLogConfirmationResponse.parse(data)).toEqual(data);
    expect(VisitLogConfirmationResponse.safeParse({ ...data, status: "DRAFT" }).success).toBe(false);
  });
});

describe("`DOCUMENT_EXTRACT` 메시지 본문", () => {
  it("본문은 `documentId`만 싣고 중복 방지 키는 `DOCUMENT_EXTRACT:{documentId}`다", () => {
    const documentId = randomUUID();
    const message = {
      messageId: randomUUID(),
      type: "DOCUMENT_EXTRACT",
      version: 1,
      idempotencyKey: idempotencyKey.documentExtract(documentId),
      traceId: "t-1",
      incidentId: null,
      createdAt: "2026-12-09T10:00:00+09:00",
      payload: { documentId },
    };
    expect(DocumentExtractMessage.parse(message).payload.documentId).toBe(documentId);
    expect(message.idempotencyKey).toBe(`DOCUMENT_EXTRACT:${documentId}`);
    expect(DocumentExtractMessage.safeParse({ ...message, payload: {} }).success).toBe(false);
  });

  it("JSON Schema가 만들어진다", () => {
    const schemas = toJsonSchemas();
    for (const name of ["document-upload-response", "document-detail-response", "visit-log-confirmation-response", "document-extract-payload"]) {
      expect(schemas[name], name).toBeDefined();
    }
  });
});

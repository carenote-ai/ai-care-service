import { randomUUID } from "node:crypto";
import {
  DocumentDetailResponse,
  DocumentReview,
  ExtractedVisitLogFields,
  idempotencyKey,
  type DocumentUploadResponse,
  type Role,
} from "@ai-care/contracts";
import { appErrorOf, type DetectionConfig, type Logger } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import { documentKeys, inspectPdf, PdfRejectedError, type DocumentStorage } from "@ai-care/shared/documents";
import { createEnvelope, type Outbox } from "@ai-care/shared/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { assertRecipientAccess } from "../auth/assignment.js";
import * as repo from "./documents.repository.js";

// PDF 업로드와 진행 조회 (명세 04 F-VLOG-03, 06장 3-7, 이슈 #152). 역할은 라우터가, 배정·본인 확인은 이 서비스가 합니다.
// PDF 검사 범위는 형식·크기·쪽수·암호·텍스트 추출까지이고 백신 검사는 하지 않습니다(**보안 확인 전**, 부록 B 23번).

export interface DocumentsDeps {
  db: NodePgDatabase<typeof schema>;
  outbox: Outbox;
  config: DetectionConfig;
  storage: DocumentStorage;
  logger: Logger;
}

export interface Actor {
  userId: string;
  role: Role;
}

export interface UploadInput {
  recipientId: string;
  filename: string;
  bytes: Uint8Array;
}

export function createDocumentsService(deps: DocumentsDeps) {
  const { db, outbox, config, storage, logger } = deps;

  async function upload(actor: Actor, input: UploadInput, traceId: string): Promise<DocumentUploadResponse> {
    // 배정된 대상자만(없는 대상자도 같은 403). 파일은 라우트가 이미 메모리로 받았습니다(크기는 `upload.pdf_max_mb`+1바이트까지만). 여기서 막으면 PDF를 풀어 검사하거나 저장하지 않습니다.
    await assertRecipientAccess(db, actor, input.recipientId);
    let pageCount: number;
    try {
      // 확장자와 파일 머리를 모두 봅니다. 확장자가 .pdf가 아니면 내용을 읽지 않고 거절합니다.
      if (!/\.pdf$/i.test(input.filename)) {
        throw new PdfRejectedError("NOT_PDF");
      }
      ({ pageCount } = await inspectPdf(input.bytes, { maxMb: config.upload.pdf_max_mb, maxPages: config.upload.pdf_max_pages }));
    } catch (error) {
      if (error instanceof PdfRejectedError) {
        // 사유 코드만 싣습니다(파일 이름·내용은 싣지 않음).
        throw appErrorOf(error.code, { reason: error.reason });
      }
      throw error;
    }
    const documentId = randomUUID();
    const storageKey = documentKeys.original(documentId);
    await storage.put(storageKey, input.bytes, "application/pdf");
    // `documents` 행과 `DOCUMENT_EXTRACT` 아웃박스를 한 트랜잭션에 씁니다. 커밋하면 바로 보고서 큐로 보냅니다.
    await outbox.transaction(async (ctx) => {
      await repo.insertDocument(ctx.tx, {
        id: documentId,
        recipientId: input.recipientId,
        uploadedBy: actor.userId,
        storageKey,
        fileSize: input.bytes.byteLength,
        pageCount,
      });
      await ctx.enqueue({
        queue: "REPORT",
        message: createEnvelope({
          type: "DOCUMENT_EXTRACT",
          idempotencyKey: idempotencyKey.documentExtract(documentId),
          traceId,
          payload: { documentId },
        }),
      });
    });
    logger.info("문서 업로드", { traceId, documentId, pageCount });
    return { documentId, status: "UPLOADED" };
  }

  async function get(actor: Actor, documentId: string, traceId: string): Promise<DocumentDetailResponse> {
    const document = await repo.findDocument(db, documentId);
    // 없는 문서와 권한 없는 문서는 같은 403으로 답합니다(존재 여부를 알려 주지 않음).
    if (!document) {
      throw appErrorOf("RECIPIENT_NOT_ASSIGNED");
    }
    if (actor.role === "CARE_WORKER") {
      // 올린 생활지원사 본인만(배정이 풀렸어도 새 대상자 자료는 못 보도록 배정도 같이 봅니다).
      if (document.uploadedBy !== actor.userId) {
        throw appErrorOf("RECIPIENT_NOT_ASSIGNED");
      }
      await assertRecipientAccess(db, actor, document.recipientId);
    } else if (actor.role === "SOCIAL_WORKER") {
      await assertRecipientAccess(db, actor, document.recipientId);
    } else {
      throw appErrorOf("AUTH_ROLE_FORBIDDEN");
    }

    const visitLog = document.status === "EXTRACTED" ? await repo.findVisitLogOfDocument(db, documentId) : undefined;
    // 이름·대상자 번호는 LLM이 아니라 서버가 채웁니다.
    const fields = visitLog
      ? ExtractedVisitLogFields.parse({
          ...(visitLog.extractedValues as object),
          recipientCode: document.recipientCode,
          recipientName: document.recipientName,
          careWorkerName: document.careWorkerName,
        })
      : null;
    const review = visitLog ? DocumentReview.parse(visitLog.review) : null;
    let extractedText: string | null = null;
    if (document.textStorageKey) {
      try {
        extractedText = new TextDecoder().decode(await storage.get(document.textStorageKey));
      } catch {
        logger.warn("원문 텍스트를 읽지 못함", { traceId, documentId });
      }
    }
    return DocumentDetailResponse.parse({
      documentId,
      status: document.status,
      visitLogId: visitLog?.id ?? null,
      fields,
      review,
      extractedText,
      failReason: document.status === "FAILED" ? document.failReason : null,
    });
  }

  return { upload, get };
}

export type DocumentsService = ReturnType<typeof createDocumentsService>;

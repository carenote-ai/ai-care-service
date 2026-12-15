import { DocumentDetailResponse, DocumentUploadResponse, VisitLogConfirmationResponse } from "@ai-care/contracts";
import { NetworkError, type Http } from "./client.js";

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, data: unknown): T {
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return parsed.data;
}

/** PDF 업로드(`POST /documents`, multipart, 202). 검사에 걸리면 400 `DOCUMENT_TYPE_NOT_ALLOWED`·`DOCUMENT_NO_TEXT`가 `ApiError`로 던져집니다. */
export async function uploadDocument(http: Http, recipientId: string, file: File): Promise<DocumentUploadResponse> {
  const form = new FormData();
  form.append("recipientId", recipientId);
  form.append("file", file, file.name);
  return parse(DocumentUploadResponse, await http.request<unknown>("POST", "/documents", { body: form }));
}

/** 추출 진행·결과(`GET /documents/{documentId}`). */
export async function getDocument(http: Http, documentId: string): Promise<DocumentDetailResponse> {
  return parse(DocumentDetailResponse, await http.request<unknown>("GET", `/documents/${encodeURIComponent(documentId)}`));
}

/** 추출 결과 확인 완료(`POST /visit-logs/{visitLogId}/confirmation`). 필수 항목이 비면 400이 `ApiError`로 던져집니다. */
export async function confirmVisitLog(http: Http, visitLogId: string): Promise<VisitLogConfirmationResponse> {
  return parse(VisitLogConfirmationResponse, await http.request<unknown>("POST", `/visit-logs/${encodeURIComponent(visitLogId)}/confirmation`));
}

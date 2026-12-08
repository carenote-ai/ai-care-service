// PDF 업로드·추출·확인 완료의 응답 형식 (명세 04 F-VLOG-03·04, 06장 3-7, 이슈 #152).
// `POST /documents`(202), `GET /documents/{documentId}`, `POST /visit-logs/{visitLogId}/confirmation`. 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 명세 06장 3-7의 예시를 그대로 옮겼습니다. 명세에 모양이 없어 이 파일에서 정한 것(명세 반영 PR 전까지 `[제안]`):
// - `GET /documents/{documentId}`의 `fields`는 AI가 추출한 값입니다. 추출 전·실패면 `null`입니다. 날짜·방문 종류를 못 읽으면 `null`이라 두 칸만 `null`을 허용합니다.
//   `recipientCode`·`recipientName`·`careWorkerName`은 서버가 채운 값입니다(LLM이 추출하지 않음).
// - `review`의 `missing`·`ambiguous`는 `eval/expected/*.json`의 `review`와 같은 모양입니다. 항목 이름은 `VisitLogFields`의 필드 이름만 받습니다.
//   `isRecipientCodeMismatch`는 문서 속 대상자 번호가 선택한 대상자와 다른지입니다(G-93, 부록 B 223번). 추출 전·실패면 `review`는 `null`입니다.
// - `extractedText`는 추출한 원문 텍스트입니다. 실패(`FAILED`)여도 텍스트를 뽑은 뒤였다면 담아 직접 입력에 씁니다.
// - 확인 완료 응답은 확정된 기록의 ID·상태·확정 시각입니다. #114가 요청 본문(`duplicateResolution`)과 중복 처리 칸을 더해 `POST /visit-logs` 응답과 같은 모양(`VisitLogSaveResponse`)으로 맞췄습니다.
import { z } from "zod";
import { Uuid } from "../common.js";
import { DocumentStatus } from "../enums/index.js";
import { ServiceType, VisitLogFields, VisitLogSaveResponse } from "../visit-log/index.js";

/** `POST /documents` 응답 `202`의 `data`. 올린 직후라 `status`는 `EXTRACTING`이거나 막 만든 `UPLOADED`입니다. */
export const DocumentUploadResponse = z.object({
  documentId: Uuid,
  status: DocumentStatus,
});
export type DocumentUploadResponse = z.infer<typeof DocumentUploadResponse>;

/** 입력 항목 이름. `review`가 가리키는 칸은 이 이름만 씁니다. */
export const VisitLogFieldName = z.enum(Object.keys(VisitLogFields.shape) as [keyof typeof VisitLogFields.shape, ...(keyof typeof VisitLogFields.shape)[]]);
export type VisitLogFieldName = z.infer<typeof VisitLogFieldName>;

/** 선택지로 확정할 수 없어 담당자 확인이 필요한 항목과 그 근거 문장. */
export const AmbiguousField = z.object({
  field: VisitLogFieldName,
  evidence: z.string(),
});
export type AmbiguousField = z.infer<typeof AmbiguousField>;

/** 추출 결과의 확인 표시. `missing`은 원문 칸이 비어 있는 필수 항목입니다. */
export const DocumentReview = z.object({
  missing: z.array(VisitLogFieldName),
  ambiguous: z.array(AmbiguousField),
  isRecipientCodeMismatch: z.boolean(),
});
export type DocumentReview = z.infer<typeof DocumentReview>;

/** 추출한 값. 확인 전이라 날짜·방문 종류도 못 읽었으면 `null`입니다. */
export const ExtractedVisitLogFields = VisitLogFields.extend({
  visitDate: VisitLogFields.shape.visitDate.nullable(),
  serviceType: ServiceType.nullable(),
});
export type ExtractedVisitLogFields = z.infer<typeof ExtractedVisitLogFields>;

/**
 * `GET /documents/{documentId}` 응답 `200`의 `data`. 올린 생활지원사 본인과 배정된 사회복지사만 봅니다.
 * - `visitLogId`: `EXTRACTED`일 때만 있습니다(`DRAFT` 기록). 그 밖에는 `null`입니다. 앱은 `visitLogId`가 없으면 `CW-030`을 엽니다.
 * - `failReason`: `FAILED`일 때 사람이 읽는 한국어 사유(개인정보 없음). 그 밖에는 `null`입니다.
 */
export const DocumentDetailResponse = z.object({
  documentId: Uuid,
  status: DocumentStatus,
  visitLogId: Uuid.nullable(),
  fields: ExtractedVisitLogFields.nullable(),
  review: DocumentReview.nullable(),
  extractedText: z.string().nullable(),
  failReason: z.string().nullable(),
});
export type DocumentDetailResponse = z.infer<typeof DocumentDetailResponse>;

/**
 * `POST /visit-logs/{visitLogId}/confirmation` 응답 `200`의 `data`. `POST /visit-logs` 응답과 같은 모양입니다(#114).
 * 옛 칸(`visitLogId`·`status`·`confirmedAt`)은 그대로이고 중복 처리 칸이 더해졌습니다. `KEEP_EXISTING`이면 `visitLogId`는 기존 기록, `discardedVisitLogId`는 취소된 추출 초안입니다.
 */
export const VisitLogConfirmationResponse = VisitLogSaveResponse;
export type VisitLogConfirmationResponse = z.infer<typeof VisitLogConfirmationResponse>;

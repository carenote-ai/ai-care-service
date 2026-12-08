// 안부확인 API의 요청·응답 형식 (명세 04 F-VLOG-01·02·04·05, 06장 2-5·3-6, 이슈 #114).
// `GET /visit-log-schema`, `POST /visit-logs`, `GET /visit-logs/{visitLogId}`, `PATCH /visit-logs/{visitLogId}`,
// `POST /visit-logs/{visitLogId}/cancellation`, `POST /visit-logs/{visitLogId}/confirmation`(본문, #152가 만든 경로).
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3). 빈 값은 필드를 빼지 않고 `null`입니다(규약 5-4).
//
// 명세에 모양이 없어 이 파일에서 정한 것(명세 반영 PR 전까지 `[제안]`):
// - 기록의 항목 값은 응답에서 `fields` 아래에 둡니다. #139(관리자 가림)·#152(추출 결과)가 같은 응답에 칸을 더합니다.
// - 저장·확인 완료의 응답은 같은 모양(`VisitLogSaveResponse`)입니다. "기존 기록 유지"면 새 기록이 없으므로 `visitLogId`는 기존 기록입니다.
// - `REPLACE`는 409가 알려 준 기존 기록(그 날짜의 가장 최근 확정 기록)을 `SUPERSEDED`로 바꿉니다.
// - 수정(`PATCH`)은 대상자를 바꾸지 않습니다. 확정된 기록은 방문일도 바꾸지 않습니다(취소 뒤 새로 입력).
import { z } from "zod";
import { DateTime, TimeOfDay, Uuid } from "../common.js";
import { VisitLogSource, VisitLogStatus } from "../enums/index.js";
import { VisitLogFields } from "./fields.js";

/**
 * 중복 기록을 다시 보낼 때의 선택 (F-VLOG-05, 06장 3-6).
 * - `KEEP_EXISTING`: 기존 기록 유지. 새 기록을 저장하지 않습니다(PDF 확인 완료면 추출 초안을 `CANCELLED`로).
 * - `REPLACE`: 새 기록으로 교체. 기존 기록을 `SUPERSEDED`로 바꾸고 지우지 않습니다.
 * - `KEEP_BOTH`: 둘 다 유지. 두 기록이 모두 확정으로 남아 그 날짜의 일일 리포트에 들어갑니다.
 */
export const DuplicateResolution = z.enum(["KEEP_EXISTING", "REPLACE", "KEEP_BOTH"]);
export type DuplicateResolution = z.infer<typeof DuplicateResolution>;

/**
 * 앱이 입력하는 항목. 정의(`VisitLogFields`)에서 PDF 추출 전용 칸(대상자 번호·이름, 작성자 이름)을 빼고, 시각은 `HH:mm`으로 묶습니다.
 * 정의에 필드를 더하면 이 형식과 `GET /visit-log-schema`의 `jsonSchema`에 함께 나타납니다.
 */
export const VisitLogInput = VisitLogFields.omit({ recipientCode: true, recipientName: true, careWorkerName: true }).extend({
  startTime: TimeOfDay.nullable(),
  endTime: TimeOfDay.nullable(),
});
export type VisitLogInput = z.infer<typeof VisitLogInput>;

/** 입력 항목 이름. */
export const VisitLogInputFieldName = z.enum(Object.keys(VisitLogInput.shape) as [keyof VisitLogInput, ...(keyof VisitLogInput)[]]);
export type VisitLogInputFieldName = z.infer<typeof VisitLogInputFieldName>;

/**
 * `POST /visit-logs` 본문 (06장 3-6).
 * - `schemaVersion`: 앱이 폼을 그린 정의 버전. 서버는 지금 정의로 검증하고, 기록에는 검증에 쓴 버전을 남깁니다.
 * - `duplicateResolution`: 처음에는 `null`. 409 `VISIT_LOG_DUPLICATE`를 받은 뒤 다시 보낼 때 고른 값을 넣습니다.
 */
export const VisitLogCreateRequest = VisitLogInput.extend({
  recipientId: Uuid,
  schemaVersion: z.string().min(1),
  duplicateResolution: DuplicateResolution.nullable(),
});
export type VisitLogCreateRequest = z.infer<typeof VisitLogCreateRequest>;

/**
 * `PATCH /visit-logs/{visitLogId}` 본문. 바꿀 항목만 보냅니다. 값을 지우려면 `null`을 보냅니다.
 * 고친 뒤의 기록 전체를 같은 정의로 다시 검사합니다(확인 전 추출 초안은 형식만 보고 필수 검사는 확인 완료 때 합니다).
 */
export const VisitLogUpdateRequest = VisitLogInput.partial();
export type VisitLogUpdateRequest = z.infer<typeof VisitLogUpdateRequest>;

/**
 * `POST /visit-logs/{visitLogId}/confirmation` 본문 (F-VLOG-05, 부록 B 211번). 본문이 없으면 `duplicateResolution: null`과 같습니다.
 */
export const VisitLogConfirmationRequest = z.object({
  duplicateResolution: DuplicateResolution.nullable(),
});
export type VisitLogConfirmationRequest = z.infer<typeof VisitLogConfirmationRequest>;

/**
 * `POST /visit-logs` 응답(새로 저장하면 `201`, `KEEP_EXISTING`이면 `200`)과 `POST /visit-logs/{visitLogId}/confirmation` 응답 `200`의 `data`.
 * - `visitLogId`: 확정으로 남은 기록. `KEEP_EXISTING`이면 기존 기록입니다.
 * - `duplicateResolution`: 이번 요청에 적용한 선택. 중복이 없었으면 `null`입니다.
 * - `supersededVisitLogId`: `REPLACE`로 `SUPERSEDED`가 된 기존 기록. 그 밖에는 `null`입니다.
 * - `discardedVisitLogId`: 확인 완료의 `KEEP_EXISTING`으로 `CANCELLED`가 된 추출 초안. 그 밖에는 `null`입니다.
 */
export const VisitLogSaveResponse = z.object({
  visitLogId: Uuid,
  status: z.literal("CONFIRMED"),
  confirmedAt: DateTime,
  duplicateResolution: DuplicateResolution.nullable(),
  supersededVisitLogId: Uuid.nullable(),
  discardedVisitLogId: Uuid.nullable(),
});
export type VisitLogSaveResponse = z.infer<typeof VisitLogSaveResponse>;

/** 409 `VISIT_LOG_DUPLICATE`의 `details` (명세 1장 9). 그 날짜의 가장 최근 확정 기록입니다. */
export const VisitLogDuplicateDetails = z.object({
  existingVisitLogId: Uuid,
});
export type VisitLogDuplicateDetails = z.infer<typeof VisitLogDuplicateDetails>;

/** 응답의 내 권한 (부록 B 224번, G-94). */
export const VisitLogPermissions = z.object({
  /** 작성자 본인이고, 기록이 확인 전·확정 상태이며, 그 날짜의 일일 리포트가 승인되기 전이면 참. 취소 버튼도 같은 값을 씁니다. */
  canEdit: z.boolean(),
});
export type VisitLogPermissions = z.infer<typeof VisitLogPermissions>;

/**
 * `GET /visit-logs/{visitLogId}`, `PATCH /visit-logs/{visitLogId}` 응답 `200`의 `data`. 배정된 담당자만 봅니다.
 * - `fields`: 입력 항목 값. `DRAFT`(추출 초안)는 날짜·제공 형태도 비어 있을 수 있습니다.
 * - `supersededById`: `SUPERSEDED`면 교체한 새 기록. 그 밖에는 `null`입니다.
 */
export const VisitLogDetail = z.object({
  visitLogId: Uuid,
  recipientId: Uuid,
  careWorkerId: Uuid,
  status: VisitLogStatus,
  source: VisitLogSource,
  documentId: Uuid.nullable(),
  schemaVersion: z.string(),
  fields: VisitLogInput.extend({
    visitDate: VisitLogInput.shape.visitDate.nullable(),
    serviceType: VisitLogInput.shape.serviceType.nullable(),
    addressConfirmed: z.boolean().nullable(),
  }),
  confirmedAt: DateTime.nullable(),
  supersededById: Uuid.nullable(),
  createdAt: DateTime,
  updatedAt: DateTime,
  myPermissions: VisitLogPermissions,
});
export type VisitLogDetail = z.infer<typeof VisitLogDetail>;

/** `POST /visit-logs/{visitLogId}/cancellation` 응답 `200`의 `data`. 기록은 지우지 않고 `CANCELLED`로 남깁니다. */
export const VisitLogCancellationResponse = z.object({
  visitLogId: Uuid,
  status: z.literal("CANCELLED"),
});
export type VisitLogCancellationResponse = z.infer<typeof VisitLogCancellationResponse>;

/** 항목 한 칸의 설명. 폼이 칸을 그리고 보이거나 숨길 때 씁니다. */
export const VisitLogSchemaField = z.object({
  name: VisitLogInputFieldName,
  /** 선택지 값. 선택형이 아니면 `null`입니다. */
  choices: z.array(z.string()).nullable(),
  /** 이 제공 형태일 때만 보이는 칸. 둘 다면 `null`입니다. */
  serviceType: z.enum(["VISIT", "PHONE"]).nullable(),
  /** 언제나 필수인지. 조건부 필수는 `rules`를 봅니다. */
  isAlwaysRequired: z.boolean(),
});
export type VisitLogSchemaField = z.infer<typeof VisitLogSchemaField>;

/**
 * `GET /visit-log-schema` 응답 `200`의 `data` (F-VLOG-01 3번). 모두 contracts의 정의에서 만듭니다.
 * - `jsonSchema`: `VisitLogInput`의 JSON Schema(형식·선택지·최대 길이).
 * - `fields`: 칸 순서와 보일 조건.
 * - `rules`: 조건 규칙의 값(`findVisitLogProblems`가 쓰는 것과 같은 상수).
 */
export const VisitLogSchemaResponse = z.object({
  schemaVersion: z.string(),
  jsonSchema: z.record(z.string(), z.unknown()),
  fields: z.array(VisitLogSchemaField),
  rules: z.object({
    alwaysRequired: z.array(VisitLogInputFieldName),
    requiredUnlessMissedCall: z.array(VisitLogInputFieldName),
    visitOnly: z.array(VisitLogInputFieldName),
    phoneOnly: z.array(VisitLogInputFieldName),
    memoMaxLength: z.number().int(),
    backdateDays: z.number().int(),
  }),
});
export type VisitLogSchemaResponse = z.infer<typeof VisitLogSchemaResponse>;

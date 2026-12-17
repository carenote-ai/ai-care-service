// 안부확인 목록의 요청·응답 형식 (명세 04 F-VLOG-08, 06장 2-5, 부록 B 212번, 이슈 #139).
// `GET /visit-logs`(쿼리, 목록 `data[]`의 한 줄)와 관리자 토큰의 `GET /visit-logs/{visitLogId}` 응답. 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 명세에 모양이 없어 이 파일에서 정한 것(명세 반영 PR 전까지 `[제안]`):
// - 쿼리 이름: `status`·`source`·`recipientId`·`from`·`to`(방문일 기준, 양끝 포함). `status`를 보내지 않으면 취소됨(`CANCELLED`)만 뺍니다.
// - 정렬: 확인 전(`DRAFT`)이 위, 그 안에서 방문일 최신 → 만든 시각 최신입니다. 쪽이 넘어가도 확인 전 줄이 위에 모입니다.
// - 한 줄의 종류는 `RECORD`(기록)·`DOCUMENT`(문서, G-79). 문서 줄은 추출이 끝나지 않았거나 실패한 문서입니다. 추출이 끝나 기록(`DRAFT`)이 생기면 기록 줄이 대신합니다.
//   서버가 문서 줄을 목록에 넣는 일은 #152가 합니다. 이 이슈는 형식과 앱의 묶는 규칙만 정합니다.
// - 담당자 목록의 범위: 지금 배정된 대상자의 기록만입니다. 배정이 풀리면 자신이 쓴 기록도 목록에서 빠집니다(단건 조회가 403이라 눌러도 볼 수 없기 때문).
//   04 F-VLOG-08의 "자신이 입력한 기록과 배정된 대상자의 기록"과 다릅니다. 명세 반영 전까지 `[제안]`입니다.
// - 관리자 응답: 허용 목록으로 만듭니다(`VISIT_LOG_ADMIN_FIELD_NAMES`). 메모 원문과 건강 상세(체온·혈압)는 칸 자체가 없습니다. 건강 상세의 범위는 보안 확인 전입니다(부록 B 16번).
//   관리자에게 남는 건강 관련 칸(`[제안]`, 보안 확인 필요): 건강 분류 `health`, 식사 `mealStatus`·`mealCount`, 복약 `medication`,
//   정서 `emotion`("위기 언급" 포함), 특이사항 유무 `specialNote`, 음성 이상 `voiceAbnormality`, 수신 여부·미수신 횟수, 낙상 위험 환경·화기·난방·카메라 상태, 주소 확인 여부.
//   목록의 `summary`에도 건강·식사·복약·정서가 나갑니다. 이 범위를 바꾸는 일은 보안 파트 결정이라 허용 목록 한 곳만 고치면 됩니다.
import { z } from "zod";
import { CursorQuery, DateOnly, DateTime, Uuid } from "../common.js";
import { DocumentStatus, VisitLogSource, VisitLogStatus } from "../enums/index.js";
import { VisitLogDetail, VisitLogInput } from "./api.js";
import { Emotion, Health, Medication, MealStatus, ServiceType } from "./fields.js";

/**
 * `GET /visit-logs` 쿼리. 담당자는 배정된 대상자의 기록만, 관리자는 모든 대상자의 기록을 읽기 전용으로 봅니다.
 * `from`·`to`는 방문일(`YYYY-MM-DD`)이고 `from`이 `to`보다 늦으면 400입니다.
 */
export const VisitLogListQuery = CursorQuery.extend({
  status: VisitLogStatus.optional(),
  source: VisitLogSource.optional(),
  recipientId: Uuid.optional(),
  from: DateOnly.optional(),
  to: DateOnly.optional(),
}).refine((query) => query.from === undefined || query.to === undefined || query.from <= query.to, {
  message: "시작일이 종료일보다 늦을 수 없습니다.",
  path: ["from"],
});
export type VisitLogListQuery = z.output<typeof VisitLogListQuery>;
export type VisitLogListQueryInput = z.input<typeof VisitLogListQuery>;

const Recipient = z.object({ id: Uuid, name: z.string() });

/** 줄의 요약 아이콘 값. 선택지 값만 있고 메모·수치는 없습니다. */
export const VisitLogListSummary = z.object({
  health: Health.nullable(),
  mealStatus: MealStatus.nullable(),
  medication: Medication.nullable(),
  emotion: Emotion.nullable(),
});
export type VisitLogListSummary = z.infer<typeof VisitLogListSummary>;

/** 기록 한 줄. `DRAFT`(확인 전 추출 초안)는 "확인 필요"로 묶입니다. */
export const VisitLogListRecord = z.object({
  kind: z.literal("RECORD"),
  visitLogId: Uuid,
  recipient: Recipient,
  status: VisitLogStatus,
  source: VisitLogSource,
  documentId: Uuid.nullable(),
  visitDate: DateOnly,
  startTime: z.string().nullable(),
  endTime: z.string().nullable(),
  serviceType: ServiceType.nullable(),
  summary: VisitLogListSummary,
  /** 작성자가 호출한 사람 본인인지 */
  isMine: z.boolean(),
  confirmedAt: DateTime.nullable(),
  createdAt: DateTime,
});
export type VisitLogListRecord = z.infer<typeof VisitLogListRecord>;

/** 문서 한 줄(#152). 읽는 중(`UPLOADED`·`EXTRACTING`)이거나 추출 실패(`FAILED`)인 문서입니다. */
export const VisitLogListDocument = z.object({
  kind: z.literal("DOCUMENT"),
  documentId: Uuid,
  recipient: Recipient,
  status: DocumentStatus,
  /** 사람이 읽는 한국어 사유. `FAILED`일 때만 있습니다. */
  failReason: z.string().nullable(),
  createdAt: DateTime,
});
export type VisitLogListDocument = z.infer<typeof VisitLogListDocument>;

/** 목록 `data[]`의 한 줄 (G-79). */
export const VisitLogListItem = z.discriminatedUnion("kind", [VisitLogListRecord, VisitLogListDocument]);
export type VisitLogListItem = z.infer<typeof VisitLogListItem>;

/** 관리자 응답에 나가는 입력 항목. 허용 목록입니다(규약 5-5). 새 칸은 여기에 적어야 나갑니다. */
export const VISIT_LOG_ADMIN_FIELD_NAMES = [
  "visitDate",
  "startTime",
  "endTime",
  "serviceType",
  "health",
  "mealStatus",
  "mealCount",
  "medication",
  "emotion",
  "specialNote",
  "fallRiskEnv",
  "fireHeating",
  "cameraStatus",
  "callResult",
  "missedCallCount",
  "voiceAbnormality",
  "addressConfirmed",
] as const satisfies readonly (keyof VisitLogInput)[];

/** 관리자 응답에서 칸이 없는 항목: 메모 원문과 건강 상세(체온·혈압). 시험이 허용 목록과 겹치지 않는지 봅니다. */
export const VISIT_LOG_ADMIN_HIDDEN_FIELD_NAMES = ["memo", "temperatureC", "systolicBp", "diastolicBp"] as const;

const adminPick = Object.fromEntries(VISIT_LOG_ADMIN_FIELD_NAMES.map((name) => [name, true])) as { [K in (typeof VISIT_LOG_ADMIN_FIELD_NAMES)[number]]: true };

/** 관리자 응답의 입력 항목 값. `VisitLogDetail.fields`에서 허용 목록의 칸만 고릅니다. */
export const VisitLogAdminFields = VisitLogDetail.shape.fields.pick(adminPick);
export type VisitLogAdminFields = z.infer<typeof VisitLogAdminFields>;

/**
 * 관리자 토큰의 `GET /visit-logs/{visitLogId}` 응답 `200`의 `data`. 읽기 전용이라 `myPermissions`는 없고, 가렸다는 표시 `isMasked`가 항상 참입니다.
 * 사유를 받아 펼치는 API는 `VisitLogSensitiveView`(#154)입니다.
 */
export const VisitLogAdminDetail = z.object({
  visitLogId: Uuid,
  recipientId: Uuid,
  careWorkerId: Uuid,
  status: VisitLogStatus,
  source: VisitLogSource,
  documentId: Uuid.nullable(),
  schemaVersion: z.string(),
  fields: VisitLogAdminFields,
  confirmedAt: DateTime.nullable(),
  supersededById: Uuid.nullable(),
  createdAt: DateTime,
  updatedAt: DateTime,
  isMasked: z.literal(true),
});
export type VisitLogAdminDetail = z.infer<typeof VisitLogAdminDetail>;


/** 펼치기로 주는 칸. 관리자 응답에서 가린 칸과 같습니다(메모 원문, 체온·혈압). 허용 목록입니다. */
export const VISIT_LOG_SENSITIVE_FIELD_NAMES = VISIT_LOG_ADMIN_HIDDEN_FIELD_NAMES;

const sensitivePick = Object.fromEntries(VISIT_LOG_SENSITIVE_FIELD_NAMES.map((name) => [name, true])) as {
  [K in (typeof VISIT_LOG_SENSITIVE_FIELD_NAMES)[number]]: true;
};

/**
 * `POST /visit-logs/{visitLogId}/sensitive-views` 응답 `200`의 `data` (F-VLOG-08, `AD-063`, 부록 B 112번, 이슈 #154. v0.12 `[제안]`).
 * 요청은 `SensitiveViewRequest`(audit-logs)입니다. 가린 칸만 주고, 나머지 칸은 관리자 상세(`VisitLogAdminDetail`)로 읽습니다.
 * 관리자의 열람 범위는 보안 확인 전입니다(부록 B 16번).
 */
export const VisitLogSensitiveView = z.object({
  visitLogId: Uuid,
  recipientId: Uuid,
  fields: VisitLogDetail.shape.fields.pick(sensitivePick),
  isMasked: z.literal(false),
});
export type VisitLogSensitiveView = z.infer<typeof VisitLogSensitiveView>;

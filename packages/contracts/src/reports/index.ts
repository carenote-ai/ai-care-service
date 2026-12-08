// 보고서 목록·상세·승인의 요청·응답 형식 (명세 04 F-RPT-04·05, 06장 2, 이슈 #141 중간발표 범위).
// `GET /reports`, `GET /reports/{reportId}`, `POST /reports/{reportId}/approval`. 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 이 파일은 사회복지사·생활지원사 화면(#142)이 쓰는 줄·상세·승인 응답만 정합니다. 나머지는 해당 이슈가 정할 때 더합니다:
// 수정(`PATCH`)·수정 내역·미리 보기·일괄 승인·반려·관리자 응답(허용 목록)·보호자 전달본.
//
// 명세 06장이 모양을 정하지 않아 이 파일에서 정한 것(명세 반영 PR 전까지 `[제안]`):
// - 목록의 쿼리 이름(`status`·`type`·`recipientId`·`isTest`)과 한 줄의 모양. 줄의 "AI 생성 실패"는 `isAiGenerationFailed`, "입력이 바뀜"은 `isInputChanged`입니다.
// - `anomalyReasons`의 한 줄 모양(`code`는 `AnomalyCode`, `text`는 화면에 보일 문장). 명세 07장은 JSON이라고만 적었습니다.
// - 승인 응답은 바뀐 상태와 승인 시각·승인한 사람만 줍니다. 승인 요청은 본문이 없습니다(사건 보고서의 확인 조건은 서버가 `reports`에서 봅니다).
// 목록 줄과 상세에는 대상자 이름이 들어 있습니다(담당자 화면이라 배정된 대상자의 보고서만 나옵니다).
import { z } from "zod";
import { CursorQuery, DateOnly, DateTime, Uuid } from "../common.js";
import { ReportStatus, ReportType } from "../enums/index.js";
import { AnomalyCode, DailyReportContent, IncidentReportContent } from "../data/report.js";

/**
 * `GET /reports` 쿼리. 배정된 대상자의 보고서만 나옵니다. `isTest`를 보내지 않으면 테스트 건도 넣습니다(명세 06장 1).
 * 정렬: 이상 소견 건이 위, 그 안에서는 만든 시각이 최신인 것부터입니다. 쪽 사이에 줄이 생겨도 같은 줄이 두 번 나오거나 빠지지 않습니다.
 */
export const ReportListQuery = CursorQuery.extend({
  status: ReportStatus.optional(),
  type: ReportType.optional(),
  recipientId: Uuid.optional(),
  isTest: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
});
export type ReportListQuery = z.output<typeof ReportListQuery>;
export type ReportListQueryInput = z.input<typeof ReportListQuery>;

/** 이상 소견 사유 한 줄. */
export const ReportAnomalyReason = z.looseObject({
  code: AnomalyCode,
  text: z.string().nullable(),
});
export type ReportAnomalyReason = z.infer<typeof ReportAnomalyReason>;

/** 목록 `data[]`의 한 줄. 본문(`content`)은 싣지 않습니다. */
export const ReportListItem = z.looseObject({
  id: Uuid,
  type: ReportType,
  status: ReportStatus,
  /** 일일 리포트의 대상 날짜. 사건 보고서는 `null` */
  reportDate: DateOnly.nullable(),
  /** 사건 보고서의 사건. 일일 리포트는 `null` */
  incidentId: Uuid.nullable(),
  recipient: z.looseObject({ id: Uuid, name: z.string() }),
  isTest: z.boolean(),
  hasAnomaly: z.boolean(),
  /** "AI 생성 실패" 표시 */
  isAiGenerationFailed: z.boolean(),
  /** "입력이 바뀜" 표시. 생성 뒤에 그 날짜의 안부확인이 바뀐 경우 */
  isInputChanged: z.boolean(),
  createdAt: DateTime,
  approvedAt: DateTime.nullable(),
});
export type ReportListItem = z.infer<typeof ReportListItem>;

/**
 * 상세 `GET /reports/{reportId}`. 본문은 `type`에 따라 `DailyReportContent`(8-1) 또는 `IncidentReportContent`입니다.
 * `GENERATING`이면 본문이 아직 없어 `content`는 `null`입니다. `version`은 수정 저장 때 확인하는 번호입니다(수정 API가 쓰며 이 범위에서는 읽기만).
 */
export const ReportDetail = ReportListItem.extend({
  /** 판 번호. 다시 생성하면 1 늘어납니다. */
  revision: z.number().int().positive(),
  /** 동시 수정 방지 번호 */
  version: z.number().int().positive(),
  content: z.union([DailyReportContent, IncidentReportContent]).nullable(),
  anomalyReasons: z.array(ReportAnomalyReason),
  /** 생성한 LLM 이름. 생성하지 못했으면 `null` */
  modelName: z.string().nullable(),
});
export type ReportDetail = z.infer<typeof ReportDetail>;

/** `POST /reports/{reportId}/approval` 응답 `200`의 `data`. 승인과 같은 트랜잭션으로 전달 작업이 등록된 뒤의 상태입니다. */
export const ReportApprovalResponse = z.looseObject({
  id: Uuid,
  status: z.literal(ReportStatus.enum.APPROVED),
  approvedAt: DateTime,
  approvedBy: Uuid,
});
export type ReportApprovalResponse = z.infer<typeof ReportApprovalResponse>;

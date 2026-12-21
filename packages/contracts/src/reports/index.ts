// 보고서 목록·상세·승인의 요청·응답 형식 (명세 04 F-RPT-04·05, 06장 2, 이슈 #141 중간발표 범위).
// `GET /reports`, `GET /reports/{reportId}`, `POST /reports/{reportId}/approval`. 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3).
//
// 담당자 화면(#142)과 관리자 조회(F-RPT-04 8번)가 쓰는 목록·상세·승인·수정·수정 내역·미리 보기·일괄 승인 형식과 반려·보완(F-RPT-06, #156) 형식입니다. 보호자 전달본 열람(#145) 형식은 파일 끝에 있습니다.
//
// 명세 06장이 모양을 정하지 않아 이 파일에서 정한 것(명세 반영 PR 전까지 `[제안]`):
// - 목록의 쿼리 이름(`status`·`type`·`recipientId`·`isTest`)과 한 줄의 모양. 줄의 "AI 생성 실패"는 `isAiGenerationFailed`, "입력이 바뀜"은 `isInputChanged`입니다.
// - `anomalyReasons`의 한 줄 모양(`code`는 `AnomalyCode`, `text`는 화면에 보일 문장). 명세 07장은 JSON이라고만 적었습니다.
// - 목록 쿼리 `status`는 쉼표로 여러 값을 받습니다("승인·전달 완료" 탭). `date`는 일일 리포트 대상 날짜입니다. `status`를 보내지 않으면 `GENERATING`은 줄에서 빠지고 `meta.generatingCount`로만 셉니다.
// - 수정 요청은 `version`과 `changes[{ path, text }]`입니다. 고칠 수 있는 `path`만 `REPORT_EDITABLE_PATHS`에 있고 그 밖은 400입니다(코드가 계산한 수치·표).
// - 상세의 `evidence`(안부확인 원 기록·사건 타임라인), 미리 보기와 관리자 응답의 모양.
// - 일괄 승인 `reportIds`는 1~100개, 중복 없음.
// - 승인 응답은 바뀐 상태와 승인 시각·승인한 사람만 줍니다. 승인 요청은 본문이 없습니다(사건 보고서의 확인 조건은 서버가 `reports`에서 봅니다).
// - 반려 요청은 `{ reason }`, 보완 완료(`regeneration`)는 일일 리포트면 본문이 없습니다. 사건 보고서의 보완 완료는 `{ supplement }`입니다(`P1`, #178).
//   입력 칸 한 개의 글자 수(2000자)와 다른 요청에 `supplement`를 실었을 때의 400은 명세가 정하지 않아 `[제안]`입니다.
// - 보완 요청 목록(`ST-070`)은 `GET /reports?supplement=true`입니다. 생활지원사는 이 쿼리로만 목록을 읽습니다.
//   반려된 사건 보고서는 그 사건을 조치한 담당자(생활지원사·사회복지사)의 목록에 나옵니다(#178).
// - 반려 정보는 목록 줄과 상세의 `rejection`입니다. 누락 항목의 `field`는 안부확인 입력 항목 이름입니다.
// 목록 줄과 상세에는 대상자 이름이 들어 있습니다(담당자 화면이라 배정된 대상자의 보고서만 나옵니다).
import { z } from "zod";
import { CursorQuery, DateOnly, DateTime, Uuid } from "../common.js";
import { DeliveryChannel, DeliveryStatus, IncidentType, ReportStatus, ReportType } from "../enums/index.js";
import { AnomalyCode, DailyReportContent, IncidentHandling, IncidentReportContent, PostureMinutes } from "../data/report.js";
import { VisitLogFieldName } from "../documents/index.js";
import { TimelineEntry } from "../data/monitoring.js";
import { ErrorCode } from "../errors/index.js";

/**
 * `GET /reports` 쿼리. 배정된 대상자의 보고서만 나옵니다. `isTest`를 보내지 않으면 테스트 건도 넣습니다(명세 06장 1).
 * 정렬: 이상 소견 건이 위, 그 안에서는 만든 시각이 최신인 것부터입니다. 쪽 사이에 줄이 생겨도 같은 줄이 두 번 나오거나 빠지지 않습니다.
 */
export const ReportListQuery = CursorQuery.extend({
  status: z
    .string()
    .transform((value) => value.split(","))
    .pipe(z.array(ReportStatus).min(1))
    .optional(),
  date: DateOnly.optional(),
  type: ReportType.optional(),
  recipientId: Uuid.optional(),
  isTest: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
  /**
   * 보완 요청 목록(`ST-070`): 반려됨과 반려 뒤 다시 만드는 중인 보고서. 일일 리포트는 보완을 요청받은 생활지원사(사회복지사는 배정된 대상자 전체),
   * 사건 보고서는 그 사건을 조치한 담당자에게만 나옵니다(#178). 생활지원사는 이 값을 보내야 합니다.
   */
  supplement: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
});
export type ReportListQuery = z.output<typeof ReportListQuery>;
export type ReportListQueryInput = z.input<typeof ReportListQuery>;

/** 목록 응답 `meta`에 더하는 값. 만들고 있는 보고서 수(목록 위 "생성 중 n건"). 검색 조건의 상태와 무관하게 배정·종류·날짜·대상자·테스트 조건은 같이 적용합니다. */
export const ReportListMeta = z.looseObject({ generatingCount: z.number().int().nonnegative() });
export type ReportListMeta = z.infer<typeof ReportListMeta>;

/** 이상 소견 사유 한 줄. */
export const ReportAnomalyReason = z.looseObject({
  code: AnomalyCode,
  text: z.string().nullable(),
});
export type ReportAnomalyReason = z.infer<typeof ReportAnomalyReason>;

/** 반려 사유의 최대 글자 수(명세 05장 `SW-032`). */
export const REPORT_REJECTION_REASON_MAX = 500;

/** 누락 항목 한 줄. 정의에 없는 이름은 서버가 버립니다(F-RPT-06 2번). */
export const ReportMissingItem = z.looseObject({ field: VisitLogFieldName, description: z.string() });
export type ReportMissingItem = z.infer<typeof ReportMissingItem>;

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
  /** 보완 요청 목록(`supplement=true`)에서만. `missingItemCount`는 정리 전이거나 AI 정리에 실패했으면 `null` */
  rejection: z.looseObject({ rejectedAt: DateTime, missingItemCount: z.number().int().nonnegative().nullable() }).optional(),
});
export type ReportListItem = z.infer<typeof ReportListItem>;

/**
 * 상세 `GET /reports/{reportId}`. 본문은 `type`에 따라 `DailyReportContent`(8-1) 또는 `IncidentReportContent`입니다.
 * `GENERATING`이면 본문이 아직 없어 `content`는 `null`입니다. `version`은 수정 저장 때 확인하는 번호입니다(수정 API가 쓰며 이 범위에서는 읽기만).
 */
export const ReportDetail = ReportListItem.extend({
  /** 반려 정보. `REJECTED`이거나 반려 뒤 다시 만드는 `GENERATING`일 때만 있습니다. `missingItems`가 `null`이면 사유만 보여 줍니다. */
  rejection: z
    .looseObject({
      reason: z.string(),
      rejectedAt: DateTime,
      rejectedByName: z.string(),
      missingItemCount: z.number().int().nonnegative().nullable(),
      missingItems: z.array(ReportMissingItem).nullable(),
    })
    .optional(),
  /** 판 번호. 다시 생성하면 1 늘어납니다. */
  revision: z.number().int().positive(),
  /** 동시 수정 방지 번호 */
  version: z.number().int().positive(),
  content: z.union([DailyReportContent, IncidentReportContent]).nullable(),
  anomalyReasons: z.array(ReportAnomalyReason),
  /** 생성한 LLM 이름. 생성하지 못했으면 `null` */
  modelName: z.string().nullable(),
  /** 검토 근거(F-RPT-04 2번). 활동 그래프 자료는 본문의 `activity`를 씁니다. */
  evidence: z
    .looseObject({
      /** 일일 리포트: 그 날짜의 확인 완료 안부확인 원 기록. 사건 보고서는 빈 배열 */
      visitLogs: z.array(
        z.looseObject({
          visitLogId: Uuid,
          startTime: z.string().nullable(),
          endTime: z.string().nullable(),
          serviceType: z.string().nullable(),
          health: z.string().nullable(),
          mealStatus: z.string().nullable(),
          mealCount: z.number().int().nullable(),
          medication: z.string().nullable(),
          emotion: z.string().nullable(),
          specialNote: z.string().nullable(),
          memo: z.string().nullable(),
          callResult: z.string().nullable(),
          careWorkerName: z.string(),
        }),
      ),
      /** 사건 보고서: 그 사건의 타임라인. 일일 리포트는 빈 배열 */
      timeline: z.array(TimelineEntry),
    })
    .optional(),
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

// ── 반려 `POST /reports/{reportId}/rejection`, 보완 완료 `POST /reports/{reportId}/regeneration` (F-RPT-06) ──

/** 사유가 비었으면 400이 아니라 422 `REJECTION_REASON_REQUIRED`라서 빈 값도 형식은 통과시킵니다. */
export const ReportRejectionRequest = z.strictObject({ reason: z.string().max(REPORT_REJECTION_REASON_MAX).optional() });
export type ReportRejectionRequest = z.infer<typeof ReportRejectionRequest>;

export const ReportRejectionResponse = z.looseObject({ id: Uuid, status: z.literal(ReportStatus.enum.REJECTED), rejectedAt: DateTime });
export type ReportRejectionResponse = z.infer<typeof ReportRejectionResponse>;

/** 사건 보고서 보완 입력 칸 한 개의 최대 글자 수. 명세가 정하지 않아 수정 요청의 글(`ReportEditRequest`, 2000자)에 맞췄습니다. `[제안]` */
export const INCIDENT_SUPPLEMENT_TEXT_MAX = 2000;

const supplementText = z.string().trim().min(1).max(INCIDENT_SUPPLEMENT_TEXT_MAX).optional();

/**
 * 사건 보고서 보완의 담당자 입력 칸(04 F-RPT-06 끝, 부록 B 226번, G-96): 원인, 이송 병원, 보호자 연락 결과, 향후 계획. 모두 선택입니다.
 * 새 판의 `content.accident`(`cause`·`hospital`·`guardianContactResult`·`plan`)에 들어갑니다. 빈 칸은 보내지 않습니다(공백만 있으면 400).
 */
export const IncidentReportSupplement = z.strictObject({
  cause: supplementText,
  hospital: supplementText,
  guardianContactResult: supplementText,
  plan: supplementText,
});
export type IncidentReportSupplement = z.infer<typeof IncidentReportSupplement>;

/**
 * `POST /reports/{reportId}/regeneration` 요청 본문. 일일 리포트의 보완 완료와 다시 생성(F-RPT-10)은 `{}`(또는 본문 없음)입니다.
 * `supplement`는 반려된 사건 보고서의 보완 완료에만 보냅니다. 그 밖의 요청에 실으면 400 `VALIDATION_FAILED`입니다. `[제안]`
 */
export const ReportRegenerationRequest = z.strictObject({ supplement: IncidentReportSupplement.optional() });
export type ReportRegenerationRequest = z.infer<typeof ReportRegenerationRequest>;

export const ReportRegenerationResponse = z.looseObject({ id: Uuid, status: z.literal(ReportStatus.enum.GENERATING), revision: z.number().int().positive() });
export type ReportRegenerationResponse = z.infer<typeof ReportRegenerationResponse>;

// ── 수정 `PATCH /reports/{reportId}` (F-RPT-04 3~6번) ────────────────────

/** 고칠 수 있는 자리. `{n}`은 0부터 세는 배열 번호입니다. 여기에 없는 자리(코드가 계산한 수치·표)는 고칠 수 없습니다. */
export const REPORT_EDITABLE_PATHS = {
  DAILY: [
    "summaryLine.text",
    "visitLogs.{n}.workSummary.text",
    "anomalies.{n}.text",
    "recommendations.{n}.text",
    "guardian.summaryLine",
    "guardian.recommendations.{n}",
  ],
  INCIDENT: ["accident.cause", "accident.plan.text", "accident.hospital", "accident.guardianContactResult"],
} as const;

export const ReportEditRequest = z.strictObject({
  /** 화면이 읽은 `version`. 지금 값과 다르면 409 `REPORT_VERSION_CONFLICT` */
  version: z.number().int().positive(),
  changes: z
    .array(z.strictObject({ path: z.string().min(1).max(100), text: z.string().trim().min(1).max(2000) }))
    .min(1)
    .max(100),
});
export type ReportEditRequest = z.infer<typeof ReportEditRequest>;

export const ReportEditResponse = ReportDetail;
export type ReportEditResponse = ReportDetail;

// ── 수정 내역 `GET /reports/{reportId}/revisions` ────────────────────────

export const ReportRevisionEntry = z.looseObject({
  id: Uuid,
  revision: z.number().int().positive(),
  reason: z.enum(["GENERATED", "EDITED", "REGENERATED", "REJECTED"]),
  /** `EDITED`만. 고친 자리와 앞뒤 값 */
  edits: z.array(z.looseObject({ path: z.string(), before: z.string().nullable(), after: z.string() })),
  /** AI가 만든 판은 `null` */
  createdBy: z.looseObject({ id: Uuid, name: z.string() }).nullable(),
  createdAt: DateTime,
});
export type ReportRevisionEntry = z.infer<typeof ReportRevisionEntry>;

export const ReportRevisionsResponse = z.looseObject({ items: z.array(ReportRevisionEntry) });
export type ReportRevisionsResponse = z.infer<typeof ReportRevisionsResponse>;

// ── 전달본 미리 보기 `GET /reports/{reportId}/previews?audience=` ──────────

export const ReportPreviewAudience = z.enum(["AGENCY", "GUARDIAN"]);
export type ReportPreviewAudience = z.infer<typeof ReportPreviewAudience>;

export const ReportPreviewQuery = z.object({ audience: ReportPreviewAudience });
export type ReportPreviewQuery = z.infer<typeof ReportPreviewQuery>;

export const ReportPreviewResponse = z.looseObject({
  audience: ReportPreviewAudience,
  type: ReportType,
  /** 전달본. 모양은 종류·받는 쪽에 따라 다릅니다(명세 F-RPT-07 허용 목록) */
  copy: z.record(z.string(), z.unknown()),
  /** 보호자용에서 뺀 항목 이름. 기관용은 빈 배열. 검토자에게만 보여 줍니다 */
  omitted: z.array(z.string()),
  recipients: z.looseObject({ agencyEmail: z.string().nullable(), guardianCount: z.number().int().nonnegative() }),
});
export type ReportPreviewResponse = z.infer<typeof ReportPreviewResponse>;

// ── 일괄 승인 `POST /report-approvals` (명세 06장 3-8) ────────────────────

export const ReportBulkApprovalRequest = z.strictObject({
  reportIds: z
    .array(Uuid)
    .min(1)
    .max(100)
    .refine((ids) => new Set(ids).size === ids.length, { message: "같은 보고서를 두 번 보낼 수 없습니다." }),
});
export type ReportBulkApprovalRequest = z.infer<typeof ReportBulkApprovalRequest>;

export const ReportBulkApprovalResult = z.union([
  z.looseObject({ reportId: Uuid, status: z.literal(ReportStatus.enum.APPROVED) }),
  z.looseObject({ reportId: Uuid, error: z.looseObject({ code: ErrorCode, message: z.string() }) }),
]);
export type ReportBulkApprovalResult = z.infer<typeof ReportBulkApprovalResult>;

export const ReportBulkApprovalResponse = z.looseObject({ results: z.array(ReportBulkApprovalResult) });
export type ReportBulkApprovalResponse = z.infer<typeof ReportBulkApprovalResponse>;

// ── 전달 현황·재전송 (명세 04 F-RPT-08, 06장 2, 이슈 #143). 배정된 사회복지사만 ──

/** 전달 실패 사유. 주소·본문 같은 값은 싣지 않고 코드만 남깁니다. */
export const ReportDeliveryFailureReason = z.enum(["PDF_FAILED", "ATTACHMENT_TOO_LARGE", "MAIL_SEND_FAILED", "MAIL_QUOTA_EXCEEDED", "PUSH_REQUEST_FAILED"]);
export type ReportDeliveryFailureReason = z.infer<typeof ReportDeliveryFailureReason>;

/** 받는 사람 하나, 채널 하나의 전달 기록. 기관은 `EMAIL`, 보호자는 `APP_PUSH`입니다. */
export const ReportDeliveryItem = z.looseObject({
  id: Uuid,
  audience: z.enum(["AGENCY", "GUARDIAN"]),
  channel: DeliveryChannel,
  /** 기관 이름 또는 보호자 이름. 메일 주소는 싣지 않습니다. */
  recipientName: z.string(),
  status: DeliveryStatus,
  attemptCount: z.number().int().nonnegative(),
  /** 실패가 아니면 `null` */
  failureReason: ReportDeliveryFailureReason.nullable(),
  deliveredAt: DateTime.nullable(),
  /** 보호자가 처음 열람한 시각 */
  readAt: DateTime.nullable(),
  /** `GET /report-deliveries/{deliveryId}/attachment`로 받을 PDF가 있음 */
  hasAttachment: z.boolean(),
  /** 남은 수동 재전송 횟수 (`report.resend_max_count`) */
  resendRemaining: z.number().int().nonnegative(),
});
export type ReportDeliveryItem = z.infer<typeof ReportDeliveryItem>;

/** `GET /reports/{reportId}/deliveries` 응답 `200`의 `data` */
export const ReportDeliveriesResponse = z.looseObject({ status: ReportStatus, items: z.array(ReportDeliveryItem) });
export type ReportDeliveriesResponse = z.infer<typeof ReportDeliveriesResponse>;

/**
 * `POST /reports/{reportId}/deliveries` 응답 `200`의 `data`. 요청 본문은 없습니다(받는 사람을 고르거나 바꿀 수 없음).
 * 실패한 건 가운데 재전송 횟수가 남은 건을 다시 보내도록 작업을 등록합니다. 결과는 전달 현황으로 확인합니다.
 */
export const ReportResendResponse = z.looseObject({ status: ReportStatus, resendCount: z.number().int().positive() });
export type ReportResendResponse = z.infer<typeof ReportResendResponse>;

// ── 관리자 토큰의 상세 (허용 목록. 건강 상세·감지 근거·메모 원문 없음) ────────

export const AdminReportDetail = ReportListItem.extend({
  revision: z.number().int().positive(),
  version: z.number().int().positive(),
  modelName: z.string().nullable(),
  /** 코드만. 사유 문장은 건강 상세가 섞일 수 있어 빼고 */
  anomalyCodes: z.array(AnomalyCode),
  /** 선택지·수치 값만 있는 본문. LLM·담당자가 쓴 문장은 싣지 않습니다. 생성 중이면 `null` */
  content: z.record(z.string(), z.unknown()).nullable(),
});
export type AdminReportDetail = z.infer<typeof AdminReportDetail>;

// ── 관리자 민감 항목 펼치기 `POST /reports/{reportId}/sensitive-views` (F-RPT-04, `AD-063`, 부록 B 112번, 이슈 #154. v0.12 `[제안]`) ──
// 요청은 `SensitiveViewRequest`(audit-logs)입니다. 관리자 상세(`AdminReportDetail`)가 뺀 항목 가운데 아래 목록의 구성만 그대로 돌려줍니다.
// 목록 밖(일일 리포트의 머리말·보호자용 문장, 사건 보고서의 기관·인적사항·생활환경·보호자용 문장)은 펼쳐도 나가지 않습니다.
// 어느 구성이 "건강 상세·감지 근거·메모 원문"인지는 명세가 정하지 않아 이 목록이 `[제안]`이고, 열람 범위는 보안 확인 전입니다(부록 B 16번).

/** 보고서 종류별로 펼치는 본문 구성. 허용 목록입니다. 새 구성은 여기에 적어야 나갑니다. */
export const REPORT_SENSITIVE_SECTIONS = {
  DAILY: ["summaryLine", "overallStatus", "visitLogs", "anomalies", "recommendations"],
  INCIDENT: ["summary", "accident", "evidence", "judgement", "result"],
} as const satisfies { DAILY: readonly (keyof DailyReportContent)[]; INCIDENT: readonly (keyof IncidentReportContent)[] };

const pickOf = <T extends string>(names: readonly T[]) => Object.fromEntries(names.map((name) => [name, true])) as { [K in T]: true };

/** `POST /reports/{reportId}/sensitive-views` 응답 `200`의 `data`. 본문이 아직 없으면(생성 중) `sections`는 `null`입니다. */
export const ReportSensitiveView = z.discriminatedUnion("type", [
  z.object({
    reportId: Uuid,
    type: z.literal(ReportType.enum.DAILY),
    revision: z.number().int().positive(),
    sections: DailyReportContent.pick(pickOf(REPORT_SENSITIVE_SECTIONS.DAILY)).nullable(),
    isMasked: z.literal(false),
  }),
  z.object({
    reportId: Uuid,
    type: z.literal(ReportType.enum.INCIDENT),
    revision: z.number().int().positive(),
    sections: IncidentReportContent.pick(pickOf(REPORT_SENSITIVE_SECTIONS.INCIDENT)).nullable(),
    isMasked: z.literal(false),
  }),
]);
export type ReportSensitiveView = z.infer<typeof ReportSensitiveView>;

// ── 보호자 전달본 열람 `GD-030`·`GD-031` (명세 04 F-RPT-09, 이슈 #145) ──
//
// 보호자 토큰의 `GET /reports`, `GET /reports/{reportId}`는 아래 형식입니다. 자기에게 전달(`DELIVERED`)된 보호자용 전달본만 나오고,
// 항목은 F-RPT-07 허용 목록입니다. 명세 06장이 모양을 정하지 않아 여기서 정했습니다(`[제안]`).

/** 보호자 목록 `data[]`의 한 줄. 정렬은 `date` 최신 순입니다. */
export const GuardianReportListItem = z.looseObject({
  id: Uuid,
  type: ReportType,
  /** 일일 리포트는 대상 날짜, 사건 보고서는 감지한 날짜(KST) */
  date: DateOnly,
  summaryLine: z.string(),
  recipient: z.looseObject({ id: Uuid, name: z.string() }),
  isTest: z.boolean(),
  /** 아직 열람하지 않음("새 글") */
  isNew: z.boolean(),
});
export type GuardianReportListItem = z.infer<typeof GuardianReportListItem>;

/** 전달본의 기관 정보. 기관명과 기관 대표 연락처만 싣습니다(담당자 개인 번호 아님). */
export const GuardianReportAgency = z.looseObject({ name: z.string(), phone: z.string().nullable() });
export type GuardianReportAgency = z.infer<typeof GuardianReportAgency>;

const dailyStatus = DailyReportContent.shape.overallStatus.shape;

export const GuardianDailyReportCopy = z.looseObject({
  date: DateOnly,
  recipientName: z.string(),
  summaryLine: z.string(),
  overallStatus: z.looseObject({
    activity: z.string(),
    health: dailyStatus.health,
    meal: dailyStatus.meal,
    medication: dailyStatus.medication,
    /** 위기 언급은 `NEEDS_CHECK`("확인 필요")로만 나갑니다. */
    emotion: z.union([dailyStatus.emotion, z.literal("NEEDS_CHECK")]),
  }),
  activity: z.looseObject({
    postureMinutes: PostureMinutes,
    hourly: z.array(z.looseObject({ hour: z.number().int().min(0).max(23), activityIndex: z.number().nonnegative() })),
  }),
  visitLogs: z.array(z.looseObject({ serviceName: z.string(), startTime: z.string().nullable(), endTime: z.string().nullable() })),
  incidents: z.array(z.looseObject({ type: IncidentType, detectedAt: z.string().nullable(), handling: IncidentHandling.nullable() })),
  recommendations: z.array(z.string()),
  agency: GuardianReportAgency,
});
export type GuardianDailyReportCopy = z.infer<typeof GuardianDailyReportCopy>;

export const GuardianIncidentReportCopy = z.looseObject({
  summaryLine: z.string(),
  agency: GuardianReportAgency,
  recipientName: z.string().nullable(),
  detectedAt: z.string(),
  place: z.string().nullable(),
  handling: IncidentHandling.nullable(),
  planSummary: z.string().nullable(),
});
export type GuardianIncidentReportCopy = z.infer<typeof GuardianIncidentReportCopy>;

const guardianDetailBase = { id: Uuid, date: DateOnly, isTest: z.boolean(), recipient: z.looseObject({ id: Uuid, name: z.string() }) };

/** 보호자 상세 `GET /reports/{reportId}`. 부르면 첫 열람 시각이 전달 기록에 남습니다. */
export const GuardianReportDetail = z.discriminatedUnion("type", [
  z.looseObject({ ...guardianDetailBase, type: z.literal(ReportType.enum.DAILY), copy: GuardianDailyReportCopy }),
  z.looseObject({ ...guardianDetailBase, type: z.literal(ReportType.enum.INCIDENT), copy: GuardianIncidentReportCopy }),
]);
export type GuardianReportDetail = z.infer<typeof GuardianReportDetail>;

// 감사 로그 조회 API의 형식 (명세 02 F-ADM-03·F-OPS-05, 05장 `AD-070`, 06장 2-6, 07장 4-8, 이슈 #192).
// `GET /audit-logs` (관리자). 응답은 `{ data: AuditLogListItem[], meta: { nextCursor, traceId } }`입니다(규약 5-3).
//
// 값 목록(동작 코드, 주체 종류, 대상 종류, 결과)은 명세 F-OPS-05와 07장 4-8 그대로입니다.
// 동작 코드의 기록 쪽 기준은 `packages/shared/src/audit/actions.ts`이고, 거기 있는 코드는 모두 여기에도 있어야 합니다.
// `ADMIN_MOCK_FALL_TRIGGERED`는 명세에 있고 기록 쪽은 #415가 더합니다. `ADMIN_LLM_MODEL_CHANGED`도 명세에 있고 기록 쪽은 #417이 더합니다.
// `ADMIN_FALL_SENSITIVITY_CHANGED`도 명세(코드 47개)에 있고 기록 쪽은 #673이 더합니다.
// `ADMIN_AGENCY_UPDATED`(기관 정보 수정, 코드 49개째)는 명세에 있고 기록 쪽은 #896이 더합니다.
// `DEVICE_REGISTRATION_CODE_ISSUED`(등록 코드 발급, 대상 `RECIPIENT`)는 #94가 더했습니다(`[제안]`).
// `INCIDENT_STATE_CONFIRMED`("상태 확인됨", 대상 `INCIDENT`)는 #129가 더했습니다(`[제안]`, 12/11 팀 확인).
//
// 명세 06장이 쿼리 이름과 한 줄의 모양을 정하지 않아 이 파일에서 정한 것(명세 반영 PR 전까지 `[제안]`):
// - 쿼리 `from`·`to`(기간), `actorId`(사용자), `action`(동작). 기간은 `occurredAt` 기준 `from` 이상 `to` 미만입니다.
// - 한 줄의 필드 이름. 07장 4-8 `audit_logs`의 칼럼 이름을 camelCase로 옮겼습니다.
// - 순서: 시각 최신순, 시각이 같으면 ID 내림차순.
//
// 넣지 않은 것(허용 목록): `detail`, `eventId`, `traceId`. 화면(05장 `AD-070`)의 표가 시각, 사용자, 동작, 대상, 결과뿐이라서입니다.
// 이름·주소·전화번호는 감사 로그에 기록 때부터 없고(#81), 응답도 같습니다. 사용자와 대상은 ID로만 줍니다.
import { z } from "zod";
import { CursorQuery, DateTime, Uuid } from "../common.js";
import { LlmTask } from "../enums/index.js";
import { FallSensitivityPreset } from "../settings/index.js";

/** 누가 했는가 `audit_logs.actor_type` (07장 4-8). */
export const AuditActorType = z.enum(["USER", "DEVICE", "SYSTEM"]);
export type AuditActorType = z.infer<typeof AuditActorType>;

/** 대상 종류 `audit_logs.target_type` (F-OPS-05, 07장 4-8). */
export const AuditTargetType = z.enum(["USER", "RECIPIENT", "DEVICE", "INCIDENT", "REPORT", "SETTINGS"]);
export type AuditTargetType = z.infer<typeof AuditTargetType>;

/** 결과 `audit_logs.result` (F-OPS-05, 07장 4-8). */
export const AuditResult = z.enum(["SUCCESS", "FAILURE"]);
export type AuditResult = z.infer<typeof AuditResult>;

/** 동작 코드 `audit_logs.action`. 명세 F-OPS-05 "동작 코드와 대상 종류" 표의 45개를 표 순서대로 둡니다. */
export const AuditAction = z.enum([
  // 계정
  "ACCOUNT_APPROVED",
  "ACCOUNT_REJECTED",
  "LOGIN_LOCKED",
  "PASSWORD_RESET",
  "ACCOUNT_SUSPENDED",
  "ACCOUNT_RESUMED",
  "BACKUP_CODE_ISSUED",
  "BACKUP_CODE_USED",
  "ABSENCE_SET",
  "ABSENCE_CLEARED",
  // 대상자
  "RECIPIENT_CREATED",
  "RECIPIENT_UPDATED",
  "ASSIGNMENT_CHANGED",
  "GUARDIAN_LINKED",
  "GUARDIAN_UNLINKED",
  "RECIPIENT_ADDRESS_VIEWED",
  "RECIPIENT_PHONE_REGISTERED",
  "RECIPIENT_PHONE_DISCONNECTED",
  "VISIT_LOG_EDITED",
  "VISIT_LOG_CANCELLED",
  "HELP_REQUEST_LIMITED",
  // 기기
  "DEVICE_REGISTERED",
  "DEVICE_TOKEN_REVOKED",
  "DEVICE_EVENT_TOO_OLD",
  "DEVICE_EVENT_MISMATCH",
  "DEVICE_RECHECK_REJECTED",
  "DEVICE_REGISTRATION_CODE_ISSUED",
  // 사건
  "INCIDENT_ACTION_RECORDED",
  "INCIDENT_RESULT_CLASSIFIED",
  "EMERGENCY_CALL_REPORTED",
  "EMERGENCY_CALL_ADDRESS_DECRYPTED",
  "INCIDENT_ADDRESS_VIEWED",
  "INCIDENT_PHONE_VIEWED",
  "INCIDENT_LIVE_VIEWED",
  "INCIDENT_LIVE_EXTENDED",
  "CONTACT_VIEW_EXTENDED",
  "INCIDENT_STATE_CONFIRMED",
  // 보고서
  "REPORT_VIEWED",
  "REPORT_EDITED",
  "REPORT_APPROVED",
  "REPORT_REJECTED",
  "REPORT_DELIVERED",
  "REPORT_RESENT",
  "REPORT_QUESTION_ASKED",
  // 관리자
  "ADMIN_REPORT_VIEWED",
  "ADMIN_VISIT_LOG_VIEWED",
  "ADMIN_SETTINGS_VIEWED",
  "ADMIN_MOCK_FALL_TRIGGERED",
  // v0.19 `[제안]` (부록 B 288번). 대상 종류 `SETTINGS`, 명세의 대상 ID는 작업 값(`LlmTask`)이지만 `targetId`는 UUID라 맞지 않습니다(형식은 #417이 정함, PR #533 본문). `detail`은 `AdminLlmModelChangedDetail`.
  "ADMIN_LLM_MODEL_CHANGED",
  // v0.19 `[제안]` (부록 B 327번, #672). 대상 종류 `SETTINGS`, 대상 ID `null`. `detail`은 `AdminFallSensitivityChangedDetail`.
  "ADMIN_FALL_SENSITIVITY_CHANGED",
  // v0.19 `[제안]` (부록 B 353번, #896). 대상 종류 `SETTINGS`, 대상 ID `null`. 어느 기관인지는 `detail.agencyId`. `detail`은 `AdminAgencyUpdatedDetail`.
  "ADMIN_AGENCY_UPDATED",
]);
export type AuditAction = z.infer<typeof AuditAction>;

/**
 * `ADMIN_LLM_MODEL_CHANGED`의 `detail` (명세 F-OPS-05, 부록 B 288번. v0.19 `[제안]`). 이 세 필드만 넣습니다.
 * `previousModel`은 바꾸기 전에 쓰던 별칭이고 저장된 값이 없었으면 그 작업의 처음 값입니다. `newModel`은 `modelAlias: null`(처음 값으로 되돌림)이면 처음 값입니다.
 * 별칭만 두고 모델의 주소·키·실제 모델 ID는 넣지 않습니다. 조회(`GET /settings/llm-models`)는 `ADMIN_SETTINGS_VIEWED`를 남깁니다.
 */
export const AdminLlmModelChangedDetail = z.strictObject({
  task: LlmTask,
  previousModel: z.string().min(1),
  newModel: z.string().min(1),
});
export type AdminLlmModelChangedDetail = z.infer<typeof AdminLlmModelChangedDetail>;

/**
 * `ADMIN_FALL_SENSITIVITY_CHANGED`의 `detail` (명세 F-OPS-05, 06장 3-12, 부록 B 327번. v0.19 `[제안]`). 이 두 필드만 넣습니다.
 * `previousPreset`은 바꾸기 전에 쓰던 묶음이고 저장된 값이 없었으면 처음 값(`fall_sensitivity.default_preset`)입니다.
 * 같은 묶음으로 다시 저장해도 한 줄 남깁니다. 묶음의 값(키별 숫자)은 넣지 않습니다.
 */
export const AdminFallSensitivityChangedDetail = z.strictObject({
  previousPreset: FallSensitivityPreset,
  newPreset: FallSensitivityPreset,
});
export type AdminFallSensitivityChangedDetail = z.infer<typeof AdminFallSensitivityChangedDetail>;

/** `ADMIN_AGENCY_UPDATED`가 알리는 기관 항목 이름. 값(주소·전화번호)은 넣지 않고 이름만 둡니다. */
export const AgencyChangedField = z.enum(["sido", "sigungu", "name", "reportEmail", "phone"]);
export type AgencyChangedField = z.infer<typeof AgencyChangedField>;

/**
 * `ADMIN_AGENCY_UPDATED`의 `detail` (명세 F-OPS-05, F-RCP-01, 부록 B 353번, 이슈 #896. v0.19 `[제안]`). 이 두 필드만 넣습니다.
 * `agencyId`는 고친 기관이고, `changedFields`는 값이 실제로 달라진 항목의 이름입니다(순서는 `AgencyChangedField`의 순서).
 * 바꾸기 전후의 값은 넣지 않습니다. 수신 주소(`reportEmail`)가 바뀐 줄은 `changedFields`에 `reportEmail`이 있는 것으로 찾습니다.
 */
export const AdminAgencyUpdatedDetail = z.strictObject({
  agencyId: Uuid,
  changedFields: z.array(AgencyChangedField).min(1),
});
export type AdminAgencyUpdatedDetail = z.infer<typeof AdminAgencyUpdatedDetail>;

// ── 관리자 민감 항목 펼치기 (명세 06장 2-5, 부록 B 112번, 이슈 #154. v0.12 `[제안]`) ──
// `POST /reports/{reportId}/sensitive-views`, `POST /visit-logs/{visitLogId}/sensitive-views`. 관리자 토큰만 부릅니다.
// 새 동작 코드를 만들지 않고 보고서는 `ADMIN_REPORT_VIEWED`, 안부확인은 `ADMIN_VISIT_LOG_VIEWED`에 `detail.via = "SENSITIVE_VIEW"`로 남깁니다.
// 관리자의 열람 범위 자체는 보안 확인 전입니다(부록 B 16번).

/** 펼치기 사유의 최대 글자 수. 명세에 값이 없어 반려 사유(`REPORT_REJECTION_REASON_MAX`)와 같게 둡니다. `[제안]` */
export const SENSITIVE_VIEW_REASON_MAX = 500;

/** 펼치기 요청 본문. 앞뒤 공백을 지운 사유가 비었으면 400 `VALIDATION_FAILED`입니다. */
export const SensitiveViewRequest = z.strictObject({
  reason: z.string().trim().min(1).max(SENSITIVE_VIEW_REASON_MAX),
});
export type SensitiveViewRequest = z.infer<typeof SensitiveViewRequest>;

/**
 * 펼치기 감사 로그의 `detail`. 사유 원문과 펼친 항목 이름을 넣고, 펼친 값은 넣지 않습니다.
 * 안부확인은 대상 종류가 `RECIPIENT`라서 기록 ID를 `visitLogId`에 둡니다.
 */
export const AdminSensitiveViewDetail = z.strictObject({
  via: z.literal("SENSITIVE_VIEW"),
  reason: z.string().min(1),
  items: z.array(z.string().min(1)).min(1),
  visitLogId: Uuid.optional(),
});
export type AdminSensitiveViewDetail = z.infer<typeof AdminSensitiveViewDetail>;

// ── 목록 `GET /audit-logs` (F-ADM-03) ──

/**
 * 목록 쿼리. 관리자만 부릅니다. 필터는 모두 선택이고, 여러 개를 보내면 모두 맞는 줄만 나옵니다.
 * - `from` 이상 `to` 미만: 감사 로그의 시각(`occurredAt`) 기준. 오프셋을 붙인 ISO 8601입니다.
 * - `actorId`: 한 사람(주체 ID)의 기록만. 기기·시스템 기록은 주체가 사용자가 아니라 나오지 않습니다.
 * - `action`: 동작 코드 하나.
 * 커서 방식이라 오프셋은 없습니다(`cursor`는 앞 쪽 응답의 `meta.nextCursor`, `limit` 기본 20·최대 100).
 */
export const AuditLogListQuery = CursorQuery.extend({
  from: DateTime.optional(),
  to: DateTime.optional(),
  actorId: Uuid.optional(),
  action: AuditAction.optional(),
}).superRefine((query, ctx) => {
  if (query.from !== undefined && query.to !== undefined && Date.parse(query.from) >= Date.parse(query.to)) {
    ctx.addIssue({ code: "custom", path: ["to"], message: "`to`는 `from`보다 뒤여야 합니다." });
  }
});
export type AuditLogListQuery = z.output<typeof AuditLogListQuery>;
export type AuditLogListQueryInput = z.input<typeof AuditLogListQuery>;

/**
 * 목록 `data[]`의 한 줄. 화면 `AD-070`의 표(시각, 사용자, 동작, 대상, 결과)에 쓰는 칸만 둡니다.
 * 시스템이 한 동작은 `actorId`가 `null`이고, 대상 ID가 없는 동작(`ADMIN_SETTINGS_VIEWED`)은 `targetId`가 `null`입니다.
 */
export const AuditLogListItem = z.looseObject({
  id: Uuid,
  occurredAt: DateTime,
  actorType: AuditActorType,
  actorId: Uuid.nullable(),
  action: AuditAction,
  targetType: AuditTargetType.nullable(),
  targetId: Uuid.nullable(),
  result: AuditResult,
});
export type AuditLogListItem = z.infer<typeof AuditLogListItem>;

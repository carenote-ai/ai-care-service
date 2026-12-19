// 오류 코드 목록의 단일 기준. 코드와 HTTP 상태는 상세 기능 명세서 1장 9가 원본입니다.
// `message`는 화면에 그대로 보여 줄 수 있는 한국어 기본 문장이고, 개인정보를 넣지 않습니다.
import { z } from "zod";
import { AppVersion } from "../common.js";

interface ErrorDefinition {
  readonly httpStatus: number;
  readonly message: string;
}

const define = <const T extends Record<string, ErrorDefinition>>(table: T): T => table;

export const ERRORS = define({
  // 400
  VALIDATION_FAILED: { httpStatus: 400, message: "입력값을 확인해 주세요." },
  DOCUMENT_TYPE_NOT_ALLOWED: { httpStatus: 400, message: "올릴 수 없는 파일입니다. 암호가 없는 PDF인지, 크기와 쪽수를 확인해 주세요." },
  DOCUMENT_NO_TEXT: { httpStatus: 400, message: "글자를 읽을 수 없는 PDF입니다. 직접 입력해 주세요." },
  // v0.19 `[제안]` (부록 B 287번). 허용 목록은 환경변수 `LLM_ALLOWED_MODELS`입니다.
  LLM_MODEL_NOT_ALLOWED: { httpStatus: 400, message: "고를 수 없는 LLM 모델입니다. 허용된 모델 중에서 골라 주세요." },
  // v0.19 `[제안]` (부록 B 327번). 묶음은 `FallSensitivityPreset`(`sit`·`high`·`normal`·`low`)입니다.
  FALL_SENSITIVITY_NOT_ALLOWED: { httpStatus: 400, message: "고를 수 없는 낙상 감지 민감도입니다. 목록에서 골라 주세요." },
  // 401
  AUTH_TOKEN_EXPIRED: { httpStatus: 401, message: "로그인이 만료되었습니다. 다시 로그인해 주세요." },
  AUTH_TOKEN_INVALID: { httpStatus: 401, message: "로그인 정보가 올바르지 않습니다. 다시 로그인해 주세요." },
  AUTH_INVALID_CREDENTIALS: { httpStatus: 401, message: "아이디 또는 비밀번호가 맞지 않습니다." },
  DEVICE_TOKEN_REVOKED: { httpStatus: 401, message: "사용이 중지된 기기입니다. 관리자에게 문의해 주세요." },
  AUTH_CODE_INVALID: { httpStatus: 401, message: "인증번호가 맞지 않습니다." },
  AUTH_CODE_EXPIRED: { httpStatus: 401, message: "인증번호가 만료되었습니다. 다시 요청해 주세요." },
  // 403
  AUTH_ROLE_FORBIDDEN: { httpStatus: 403, message: "이 기능을 쓸 권한이 없습니다." },
  AUTH_ACCOUNT_NOT_ACTIVE: { httpStatus: 403, message: "사용할 수 없는 계정입니다. 승인 상태를 확인해 주세요." },
  RECIPIENT_NOT_ASSIGNED: { httpStatus: 403, message: "담당하지 않는 대상자입니다." },
  INCIDENT_ACTION_NOT_ALLOWED: { httpStatus: 403, message: "이 사건에 조치할 수 있는 담당자가 아닙니다." },
  LIVE_ACCESS_EXPIRED: { httpStatus: 403, message: "실시간 보기 시간이 끝났습니다." },
  CLIENT_VERSION_UNSUPPORTED: { httpStatus: 403, message: "앱을 최신 버전으로 업데이트해 주세요." },
  MOCK_FALL_DISABLED: { httpStatus: 403, message: "이 환경에서는 모의 낙상을 보낼 수 없습니다." },
  // 404
  RESOURCE_NOT_FOUND: { httpStatus: 404, message: "요청한 대상을 찾을 수 없습니다." },
  // 409
  INCIDENT_ALREADY_CLOSED: { httpStatus: 409, message: "이미 종료된 사건입니다." },
  // 결과 분류(F-INC-04, #676)를 끝나지 않은 사건에 보냄. 명세 1장 9의 표에 없는 코드라 PR 본문에 `[제안]`으로 남깁니다.
  INCIDENT_NOT_CLOSED: { httpStatus: 409, message: "아직 끝나지 않은 사건입니다. 사건이 끝난 뒤 결과를 분류해 주세요." },
  REPORT_STATUS_CONFLICT: { httpStatus: 409, message: "지금 상태에서는 할 수 없는 작업입니다. 보고서 상태를 확인해 주세요." },
  VISIT_LOG_DUPLICATE: { httpStatus: 409, message: "같은 날짜의 안부확인 기록이 이미 있습니다." },
  REGISTRATION_CODE_USED: { httpStatus: 409, message: "이미 사용한 코드입니다." },
  REGISTRATION_CODE_EXPIRED: { httpStatus: 409, message: "만료되었거나 취소된 코드입니다." },
  // v0.19 `[제안]` (부록 B 364번). 로그인한 보호자가 이미 연결 중인 대상자의 초대 코드를 `POST /guardians`로 보냄. 코드는 쓰이지 않습니다.
  GUARDIAN_ALREADY_LINKED: { httpStatus: 409, message: "이미 연결된 어르신입니다." },
  ASSIGNMENT_CONFLICT: { httpStatus: 409, message: "1차와 2차 담당자는 서로 다른 사람이어야 합니다." },
  USER_LOGIN_ID_TAKEN: { httpStatus: 409, message: "이미 쓰고 있는 아이디입니다." },
  USER_HAS_ALERT_ASSIGNMENT: { httpStatus: 409, message: "1·2차 담당으로 배정된 계정입니다. 배정을 먼저 바꿔 주세요." },
  USER_STATUS_CONFLICT: { httpStatus: 409, message: "이미 처리된 가입 신청입니다." },
  RECIPIENT_NOT_ACTIVE: { httpStatus: 409, message: "운영 중이 아닌 대상자입니다." },
  RECIPIENT_HAS_ACTIVE_INCIDENT: { httpStatus: 409, message: "진행 중인 사건이 있어 운영을 종료할 수 없습니다." },
  RECIPIENT_ACTIVATION_NOT_READY: { httpStatus: 409, message: "운영 중으로 바꾸기 위한 조건이 아직 갖춰지지 않았습니다." },
  REPORT_VERSION_CONFLICT: { httpStatus: 409, message: "다른 사람이 먼저 수정했습니다. 새로 불러온 뒤 다시 수정해 주세요." },
  REPORT_OUTCOME_REQUIRED: { httpStatus: 409, message: "결과 분류를 먼저 입력해 주세요." },
  REPORT_PREVIEW_REQUIRED: { httpStatus: 409, message: "기관용과 보호자용 미리 보기를 모두 확인해 주세요." },
  REPORT_HAS_ANOMALY: { httpStatus: 409, message: "이상 소견이 있는 보고서는 일괄 승인할 수 없습니다." },
  // v0.19 `[제안]` (부록 B 363번). "입력이 바뀜"이 켜진 일일 리포트의 승인(개별·일괄). 다시 생성하면 표시가 꺼집니다(F-VLOG-02 8번).
  REPORT_INPUT_CHANGED: { httpStatus: 409, message: "보고서를 만든 뒤 그날의 안부확인이 바뀌었습니다. 다시 생성한 뒤 승인해 주세요." },
  INCIDENT_REOPEN_NOT_ALLOWED: { httpStatus: 409, message: "이 사건은 다시 열 수 없습니다." },
  INCIDENT_CHECK_NOT_PENDING: { httpStatus: 409, message: "지금은 답할 수 있는 확인 요청이 없습니다." },
  HELP_REQUEST_NOT_CANCELLABLE: { httpStatus: 409, message: "취소할 수 있는 시간이 지났습니다." },
  CONTACT_VIEW_EXTEND_NOT_ALLOWED: { httpStatus: 409, message: "연락처 보기 시간을 늘릴 수 없습니다." },
  LIVE_EXTEND_NOT_ALLOWED: { httpStatus: 409, message: "실시간 보기 시간을 더 늘릴 수 없습니다." },
  RECHECK_DATA_REJECTED: { httpStatus: 409, message: "재확인 자료를 받을 수 없습니다." },
  EVENT_TOO_OLD: { httpStatus: 409, message: "너무 오래된 감지 기록입니다." },
  MOCK_FALL_DEVICE_NOT_ALLOWED: { httpStatus: 409, message: "모의 낙상을 보낼 수 없는 기기입니다." },
  MOCK_FALL_INCIDENT_IN_PROGRESS: { httpStatus: 409, message: "끝나지 않은 사건이 있어 모의 낙상을 보낼 수 없습니다. 앞 사건을 먼저 끝내 주세요." },
  // 422
  REJECTION_REASON_REQUIRED: { httpStatus: 422, message: "반려 사유를 입력해 주세요." },
  // 429
  AUTH_LOGIN_LOCKED: { httpStatus: 429, message: "로그인 시도가 많아 잠시 잠겼습니다. 잠시 뒤 다시 시도해 주세요." },
  AUTH_CODE_RESEND_LIMITED: { httpStatus: 429, message: "인증번호를 너무 자주 요청했습니다. 잠시 뒤 다시 시도해 주세요." },
  CHAT_RATE_LIMITED: { httpStatus: 429, message: "질문을 너무 자주 보냈습니다. 잠시 뒤 다시 시도해 주세요." },
  HELP_REQUEST_LIMITED: { httpStatus: 429, message: "도움 요청이 너무 많습니다. 급하면 119에 직접 전화해 주세요." },
  // 500, 503
  INTERNAL_ERROR: { httpStatus: 500, message: "서버에서 문제가 생겼습니다. 잠시 뒤 다시 시도해 주세요." },
  CHAT_BUSY: { httpStatus: 503, message: "질문이 많아 지금은 답할 수 없습니다. 잠시 뒤 다시 시도해 주세요." },
  // `/ready` 전용(#76). 명세 1장 9의 표에 없는 코드라 PR 본문에 남깁니다.
  SERVICE_NOT_READY: { httpStatus: 503, message: "서비스가 아직 준비되지 않았습니다." },
});

export type ErrorCode = keyof typeof ERRORS;

const errorCodes = Object.keys(ERRORS) as [ErrorCode, ...ErrorCode[]];
export const ErrorCode = z.enum(errorCodes);

/** `CLIENT_VERSION_UNSUPPORTED`의 `details.reason`. 보안 차단 버전보다 낮을 때만 싣습니다(회의1202 28번). */
export const ClientVersionUnsupportedReason = z.enum(["SECURITY_BLOCKED"]);
export type ClientVersionUnsupportedReason = z.infer<typeof ClientVersionUnsupportedReason>;

/**
 * 403 `CLIENT_VERSION_UNSUPPORTED`의 `details` (명세 05장 `CM-091`, 이슈 #123). 앱이 업데이트 안내에 씁니다.
 * - `currentVersion`: 요청 헤더 `X-App-Version`의 값. `requiredVersion`: 지금 필요한 버전(최소 지원 버전, 보안 차단이면 보안 차단 버전).
 * - `reason`: 보안 차단 버전보다 낮을 때만 `SECURITY_BLOCKED`, 그 밖에는 `null`.
 * 필드 이름은 명세에 없어 이 파일에서 정한 `[제안]`입니다.
 */
export const ClientVersionUnsupportedDetails = z.strictObject({
  currentVersion: AppVersion,
  requiredVersion: AppVersion,
  reason: ClientVersionUnsupportedReason.nullable(),
});
export type ClientVersionUnsupportedDetails = z.infer<typeof ClientVersionUnsupportedDetails>;

/** 잠금·횟수 제한 오류의 `details` (부록 B 239번). 다시 시도할 수 있을 때까지 남은 초. */
export const RetryAfterDetails = z.object({ retryAfterSec: z.number().int().nonnegative() });
export type RetryAfterDetails = z.infer<typeof RetryAfterDetails>;

/** `details.retryAfterSec`를 싣는 오류 코드. */
export const RETRY_AFTER_ERRORS = ["AUTH_LOGIN_LOCKED", "AUTH_CODE_RESEND_LIMITED", "CHAT_RATE_LIMITED"] as const satisfies readonly ErrorCode[];

/** 400 `VALIDATION_FAILED`의 `details`. 입력값 자체는 담지 않고 필드와 사유 코드만 담습니다. */
export const ValidationFailedDetails = z.object({
  fields: z.array(z.object({ field: z.string(), reason: z.string() })),
});
export type ValidationFailedDetails = z.infer<typeof ValidationFailedDetails>;

/** 실패 응답 `{ error: { code, message, details, traceId } }` (규약 5-3). */
export const ErrorResponse = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().nullable(),
    traceId: z.string(),
  }),
});
export type ErrorResponse = z.infer<typeof ErrorResponse>;

// 공통 오류. 코드 목록의 원본은 `packages/contracts/errors`(#77)이고, 그 전까지 이 세 개만 상수로 둡니다.
// #77이 contracts/errors를 만들면 이 값을 거기서 가져오게 바꿉니다.
export const COMMON_ERRORS = {
  VALIDATION_FAILED: { code: "VALIDATION_FAILED", httpStatus: 400, message: "입력값을 확인해 주세요." },
  RESOURCE_NOT_FOUND: { code: "RESOURCE_NOT_FOUND", httpStatus: 404, message: "요청한 대상을 찾을 수 없습니다." },
  INTERNAL_ERROR: { code: "INTERNAL_ERROR", httpStatus: 500, message: "서버에서 문제가 생겼습니다. 잠시 뒤 다시 시도해 주세요." },
  // `/ready` 전용. 명세 01장 9의 오류 코드 표에 없는 값이라 PR 본문에 남깁니다(#77에서 정함).
  SERVICE_NOT_READY: { code: "SERVICE_NOT_READY", httpStatus: 503, message: "서비스가 아직 준비되지 않았습니다." },
} as const;

export type CommonErrorCode = keyof typeof COMMON_ERRORS;

/** 서비스 계층에서 던지면 오류 처리기가 `{ error: { code, message, details, traceId } }`로 바꿉니다. */
export class AppError extends Error {
  constructor(
    readonly code: string,
    readonly httpStatus: number,
    message: string,
    readonly details: unknown = null,
  ) {
    super(message);
    this.name = "AppError";
  }
}

export function appErrorOf(code: CommonErrorCode, details: unknown = null, message?: string): AppError {
  const base = COMMON_ERRORS[code];
  return new AppError(base.code, base.httpStatus, message ?? base.message, details);
}

export interface FieldIssue {
  field: string;
  reason: string;
}

/** 400 `VALIDATION_FAILED`. `details.fields`에 필드별 사유 코드를 담습니다. 입력값 자체는 담지 않습니다. */
export function validationFailed(fields: FieldIssue[]): AppError {
  return appErrorOf("VALIDATION_FAILED", { fields });
}

export function notFound(): AppError {
  return appErrorOf("RESOURCE_NOT_FOUND");
}

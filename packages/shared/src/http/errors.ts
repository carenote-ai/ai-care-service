// 공통 오류. 코드·HTTP 상태·기본 문장의 원본은 `@ai-care/contracts`의 `ERRORS`(명세 1장 9)입니다.
import { ERRORS, type ErrorCode } from "@ai-care/contracts/errors";

const pick = <const C extends ErrorCode>(code: C) => ({ code, ...ERRORS[code] });

/** 오류 처리기와 `/ready`가 직접 쓰는 코드. 값은 contracts에서 가져옵니다. */
export const COMMON_ERRORS = {
  VALIDATION_FAILED: pick("VALIDATION_FAILED"),
  RESOURCE_NOT_FOUND: pick("RESOURCE_NOT_FOUND"),
  INTERNAL_ERROR: pick("INTERNAL_ERROR"),
  SERVICE_NOT_READY: pick("SERVICE_NOT_READY"),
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

/** contracts의 오류 코드로 `AppError`를 만듭니다. HTTP 상태와 기본 문장은 목록의 값입니다. */
export function appErrorOf(code: ErrorCode, details: unknown = null, message?: string): AppError {
  const base = ERRORS[code];
  return new AppError(code, base.httpStatus, message ?? base.message, details);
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

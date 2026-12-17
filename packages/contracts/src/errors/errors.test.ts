import { describe, expect, it } from "vitest";
import { codeValues, readRepoFile, section, tableRows } from "../test-helpers.js";
import { ERRORS, ErrorCode, RETRY_AFTER_ERRORS, RetryAfterDetails } from "./index.js";

const spec = readRepoFile("docs", "02-requirements", "상세_기능_명세서", "01_공통_기준.md");
const specRows = tableRows(section(spec, "9. 오류 코드")).flatMap((row) => codeValues(row[1] ?? "").map((code) => [code, Number(row[0])] as const));

/**
 * 명세 1장 9의 표에 없고 contracts에만 있는 코드. PR 본문에 적었습니다.
 * `INCIDENT_CHECK_NOT_PENDING`: 닫은 뒤 확인·도착 확인·본인 확인의 답을 받을 때가 아님(#135·#170).
 * `HELP_REQUEST_NOT_CANCELLABLE`·`HELP_REQUEST_LIMITED`: 도움 요청 취소 시간이 지남, 1시간 상한을 넘음(#170).
 */
const NOT_IN_SPEC = ["INCIDENT_NOT_CLOSED", "INCIDENT_CHECK_NOT_PENDING", "HELP_REQUEST_NOT_CANCELLABLE", "HELP_REQUEST_LIMITED", "SERVICE_NOT_READY"];

describe("명세 1장 9와 오류 코드 목록이 같다", () => {
  it("표의 코드가 모두 같은 HTTP 상태로 있다", () => {
    expect(specRows.length).toBeGreaterThanOrEqual(40);
    for (const [code, status] of specRows) {
      expect(ERRORS, code).toHaveProperty(code);
      expect(ERRORS[code as ErrorCode].httpStatus, code).toBe(status);
    }
  });

  it("표에 없는 코드는 정한 것뿐이다", () => {
    const specCodes = new Set(specRows.map(([code]) => code));
    expect(Object.keys(ERRORS).filter((code) => !specCodes.has(code))).toEqual(NOT_IN_SPEC);
  });

  it("v0.17에서 뺀 LIVE_CONSENT_REQUIRED가 없다 (부록 B 247번)", () => {
    expect(ERRORS).not.toHaveProperty("LIVE_CONSENT_REQUIRED");
  });

  it("메시지는 한국어 문장이고 비어 있지 않다", () => {
    for (const [code, { message }] of Object.entries(ERRORS)) expect(message, code).toMatch(/[가-힣].*[.]$/);
  });

  it("retryAfterSec를 싣는 코드는 429이고 값은 정수 초다", () => {
    for (const code of RETRY_AFTER_ERRORS) expect(ERRORS[code].httpStatus).toBe(429);
    expect(RetryAfterDetails.safeParse({ retryAfterSec: 30 }).success).toBe(true);
    expect(RetryAfterDetails.safeParse({ retryAfterSec: 1.5 }).success).toBe(false);
  });

  it("FALL_SENSITIVITY_NOT_ALLOWED는 400이다 (부록 B 327번)", () => {
    expect(ERRORS.FALL_SENSITIVITY_NOT_ALLOWED.httpStatus).toBe(400);
  });

  it("LLM_MODEL_NOT_ALLOWED는 400이다 (부록 B 287번)", () => {
    expect(ERRORS.LLM_MODEL_NOT_ALLOWED.httpStatus).toBe(400);
  });

  it("ErrorCode enum이 목록과 같다", () => {
    expect(ErrorCode.options).toEqual(Object.keys(ERRORS));
  });
});

import { describe, expect, it } from "vitest";
import { checkAccess } from "./access.js";

const code = (c: string) => expect.objectContaining({ code: c });

describe("권한 검사 함수 checkAccess (F-AUTH-05, 01장 9)", () => {
  it("ACTIVE 계정은 역할이 맞으면 통과한다", () => {
    expect(() => checkAccess({ role: "CARE_WORKER", status: "ACTIVE" }, { roles: ["CARE_WORKER", "SOCIAL_WORKER"] })).not.toThrow();
    expect(() => checkAccess({ role: "GUARDIAN", status: "ACTIVE" })).not.toThrow();
  });

  it("역할이 맞지 않으면 403 AUTH_ROLE_FORBIDDEN (보호자가 담당자 전용 동작)", () => {
    expect(() => checkAccess({ role: "GUARDIAN", status: "ACTIVE" }, { roles: ["CARE_WORKER", "SOCIAL_WORKER"] })).toThrowError(code("AUTH_ROLE_FORBIDDEN"));
  });

  it("표시가 없는 경로는 PENDING·REJECTED에 403 AUTH_ACCOUNT_NOT_ACTIVE", () => {
    for (const status of ["PENDING", "REJECTED"] as const) {
      expect(() => checkAccess({ role: "CARE_WORKER", status })).toThrowError(code("AUTH_ACCOUNT_NOT_ACTIVE"));
    }
  });

  it("`ACTIVE가 아니어도 되는 경로` 표시가 있으면 PENDING·REJECTED도 통과한다", () => {
    for (const status of ["PENDING", "REJECTED"] as const) {
      expect(() => checkAccess({ role: "CARE_WORKER", status }, { allowInactive: true })).not.toThrow();
    }
  });

  it("SUSPENDED와 삭제된 계정은 표시가 있어도 거절한다", () => {
    expect(() => checkAccess({ role: "CARE_WORKER", status: "SUSPENDED" }, { allowInactive: true })).toThrowError(code("AUTH_ACCOUNT_NOT_ACTIVE"));
    expect(() => checkAccess({ role: "CARE_WORKER", status: "ACTIVE", deletedAt: new Date() }, { allowInactive: true })).toThrowError(code("AUTH_ACCOUNT_NOT_ACTIVE"));
  });

  it("역할 검사보다 계정 상태 검사가 먼저다", () => {
    expect(() => checkAccess({ role: "GUARDIAN", status: "PENDING" }, { roles: ["ADMIN"] })).toThrowError(code("AUTH_ACCOUNT_NOT_ACTIVE"));
  });
});

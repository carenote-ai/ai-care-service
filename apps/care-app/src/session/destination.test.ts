import { describe, expect, it } from "vitest";
import { ROUTES } from "../routes.js";
import { decideDestination, type DestinationInput } from "./destination.js";

const base: DestinationInput = { role: "CARE_WORKER", status: "ACTIVE", mustChangePassword: false, needsPermissionSetup: false };
const route = (input: Partial<DestinationInput>) => decideDestination({ ...base, ...input });

describe("decideDestination: CM-030 → CM-011 → CM-040 → 역할별 홈", () => {
  it("역할별 홈", () => {
    expect(route({})).toEqual({ kind: "route", to: ROUTES.careWorkerHome });
    expect(route({ role: "SOCIAL_WORKER" })).toEqual({ kind: "route", to: ROUTES.socialWorkerHome });
    expect(route({ role: "GUARDIAN" })).toEqual({ kind: "route", to: ROUTES.guardianHome });
  });

  it("승인 대기·반려는 다른 조건과 상관없이 CM-030", () => {
    for (const status of ["PENDING", "REJECTED"] as const) {
      expect(route({ status, mustChangePassword: true, needsPermissionSetup: true })).toEqual({ kind: "route", to: ROUTES.pendingApproval });
    }
  });

  it("새 비밀번호가 권한 설정보다 먼저", () => {
    expect(route({ mustChangePassword: true, needsPermissionSetup: true })).toEqual({ kind: "route", to: ROUTES.newPassword });
  });

  it("권한 설정이 필요하면 CM-040, 아니면 홈", () => {
    expect(route({ needsPermissionSetup: true })).toEqual({ kind: "route", to: ROUTES.permissions });
  });

  it("관리자·정지·대상자 계정은 들어가지 못한다", () => {
    expect(route({ role: "ADMIN" })).toEqual({ kind: "blocked", reason: "ADMIN" });
    expect(route({ status: "SUSPENDED" })).toEqual({ kind: "blocked", reason: "SUSPENDED" });
    expect(route({ role: "RECIPIENT" })).toEqual({ kind: "blocked", reason: "RECIPIENT" });
  });
});

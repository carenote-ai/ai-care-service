import { describe, expect, it } from "vitest";
import type { ExpectedPath } from "./expected-paths.js";
import { EXPECTED_P0_PATHS } from "./expected-paths.js";
import { checkPaths, normalizePath } from "./swagger.js";

const expected: ExpectedPath[] = [
  { method: "GET", path: "/incidents/{incidentId}", feature: "F-INC-02", bundle: 2 },
  { method: "POST", path: "/incidents/{incidentId}/actions", feature: "F-INC-03", bundle: 2 },
  { method: "POST", path: "/incidents/{incidentId}/dispatch-checks", feature: "F-INC-11", bundle: 2, pendingIssue: 135 },
  { method: "DELETE", path: "/auth/sessions/current", feature: "F-AUTH-04", bundle: 1 },
];

describe("checkPaths", () => {
  it("경로 변수 이름이 달라도 같은 경로로 본다", () => {
    expect(normalizePath("/api/v1/incidents/{id}")).toBe(normalizePath("/api/v1/incidents/{incidentId}"));
  });

  it("빠진 경로를 메서드와 함께 찾고, 병합 대기 경로는 따로 모은다", () => {
    const doc = {
      paths: {
        "/api/v1/incidents/{id}": { get: {} },
        "/api/v1/incidents/{id}/actions": { get: {} },
        "/api/v1/auth/sessions/current": { delete: {} },
      },
    };
    const result = checkPaths(doc, expected);
    expect(result.found).toBe(2);
    expect(result.missing.map((m) => `${m.method} ${m.path}`)).toEqual(["POST /incidents/{incidentId}/actions"]);
    expect(result.pending.map((m) => m.path)).toEqual(["/incidents/{incidentId}/dispatch-checks"]);
  });

  it("paths가 없는 문서는 오류로 본다", () => {
    expect(() => checkPaths({}, expected)).toThrow(/paths/);
  });

  it("기대 목록에 같은 경로가 두 번 있지 않다", () => {
    const keys = EXPECTED_P0_PATHS.map((p) => `${p.method} ${p.path}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

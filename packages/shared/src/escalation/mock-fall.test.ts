import { describe, expect, it } from "vitest";
import { isMockFallIncident, isUnobservedCandidate, mockFallRecheckVerdict } from "./mock-fall.js";

// 관리자 모의 낙상 사건의 재확인 입력과 "상태를 볼 수 없음" 제외 (명세 F-ADM-05 6번, F-ESC-03, F-ESC-10, 부록 B 295번, #415).

describe("모의 낙상 사건의 판정 입력", () => {
  it("LYING은 위험 지속, RECOVER는 회복이고 판정 불가는 나오지 않는다", () => {
    expect(mockFallRecheckVerdict({ mockFallScenario: "LYING" })).toEqual({ result: "DANGER_PERSISTS", reason: "MOCK_FALL_SCENARIO" });
    expect(mockFallRecheckVerdict({ mockFallScenario: "RECOVER" })).toEqual({ result: "RECOVERED", reason: "MOCK_FALL_SCENARIO" });
  });

  it("모의 사건이 아니면 null이라 좌표로 판정한다", () => {
    expect(mockFallRecheckVerdict({ mockFallScenario: null })).toBeNull();
  });

  it("모의 사건은 '상태를 볼 수 없음' 판정 대상에서 빠진다", () => {
    expect(isMockFallIncident({ mockFallScenario: "LYING" })).toBe(true);
    expect(isUnobservedCandidate({ mockFallScenario: "LYING" })).toBe(false);
    expect(isUnobservedCandidate({ mockFallScenario: "RECOVER" })).toBe(false);
    expect(isUnobservedCandidate({ mockFallScenario: null })).toBe(true);
  });
});

import type { MockFallScenario } from "@ai-care/contracts";
import type { RecheckVerdict } from "./recheck.js";

// 관리자 모의 낙상(명세 02 F-ADM-05 6번, 03 F-ESC-03 "모의 낙상 사건", F-ESC-10, 부록 B 295번, 이슈 #415)으로 만든 사건의 판정 입력.
// 모의 사건에는 좌표를 보내는 감지 폰이 없어 재확인을 좌표 대신 고른 각본으로 판정합니다. 판정 뒤의 처리(119 공통 함수, 119 보류, 회복 확인 대기)는 실제 사건과 같습니다.
// 체인 코드에서 바뀌는 곳은 재확인 판정의 입력(`recheck-handlers.ts`)과 "상태를 볼 수 없음" 판정에서 빼는 것뿐입니다.

/** 모의 낙상 사건인가. `incidents.mock_fall_scenario`가 있으면 모의 사건입니다. */
export function isMockFallIncident(incident: { mockFallScenario: MockFallScenario | null }): boolean {
  return incident.mockFallScenario !== null;
}

/**
 * 모의 사건의 재확인 결과. `LYING`(누움 계속)은 위험 지속, `RECOVER`(회복)는 회복입니다. 모의 사건이 아니면 `null`이고 좌표로 판정합니다.
 * 판정 불가는 나오지 않으므로 새 좌표를 다시 요청하는 일이 되풀이되지 않습니다.
 */
export function mockFallRecheckVerdict(incident: { mockFallScenario: MockFallScenario | null }): RecheckVerdict | null {
  switch (incident.mockFallScenario) {
    case "LYING":
      return { result: "DANGER_PERSISTS", reason: "MOCK_FALL_SCENARIO" };
    case "RECOVER":
      return { result: "RECOVERED", reason: "MOCK_FALL_SCENARIO" };
    default:
      return null;
  }
}

/**
 * "상태를 볼 수 없음"(F-ESC-10, #129) 판정에 넣는 사건인가. 모의 사건은 늘 좌표가 없어 넣으면 정상 체인을 시험할 수 없으므로 뺍니다.
 * #129가 "상태를 볼 수 없음"을 만들 때 이 함수로 거릅니다(지금 main에는 그 판정이 아직 없습니다).
 */
export function isUnobservedCandidate(incident: { mockFallScenario: MockFallScenario | null }): boolean {
  return !isMockFallIncident(incident);
}

// 사건 대응 화면(ST-020)·사건 기록 화면(ST-031)을 상태별로 보는 mock 자료(#131). 모두 가린 이름("홍○○")과 가상 값뿐입니다.
// 브라우저에서는 `__careAppMock.scenarios.start("acting")`처럼 부르고, 시험은 `server.incidents.create(INCIDENT_SCENARIOS.acting)`처럼 씁니다.
// 서버(#130)가 붙으면 이 파일은 `src/mocks/`와 함께 지웁니다.
import type { MockIncidentInit, MockIncidents } from "./mockServer.js";

const MIN = 60;

export const INCIDENT_SCENARIOS = {
  /** 진행 중: 조치 버튼 3개, 남은 시간 막대, 보호자 미확인 */
  active: { type: "FALL", dueInSec: 54, guardian: { isAlertEnabled: true } },
  /** 2차로 넘어감, 보호자가 확인함(확인 시각은 이 파일을 불러온 때) */
  second: { type: "FALL", status: "NOTIFYING_2ND", dueInSec: 40, guardian: { isAlertEnabled: true, readAt: new Date().toISOString() } },
  /** 카메라가 여러 대: 지금 좌표가 잡히는 카메라를 표시 */
  multiCamera: { type: "FALL", cameras: [{ label: "거실" }, { label: "침실", isTracking: true }] },
  /** 주소를 풀지 못함 */
  addressError: { type: "FALL", addressError: true },
  /** 도움 요청 */
  help: { type: "HELP_REQUEST", emergencyCall: { isAccepted: true } },
  /** 다른 담당자가 현장 대응으로 조치함(내 조치 아님): 119 신고만 켜짐, 주소 보기 42분 남음 */
  otherActed: { type: "FALL", status: "RESOLVED", timer: null, dueInSec: null, action: { actionType: "ON_SITE", by: "OTHER" }, contactViewInSec: 42 * MIN },
  /** 내가 조치함(대응 중): 주소 보기 42분 남음, 연장 버튼은 아직 없음 */
  acting: { type: "FALL", status: "RESOLVED", timer: null, dueInSec: null, action: { actionType: "ON_SITE", by: "SELF" }, contactViewInSec: 42 * MIN },
  /** 내가 조치함, 끝나기 8분 전: 연장 버튼이 보임 */
  actingEnding: { type: "FALL", status: "RESOLVED", timer: null, dueInSec: null, action: { actionType: "ON_SITE", by: "SELF" }, contactViewInSec: 8 * MIN },
  /** 회복 확인 대기 */
  recovery: { type: "FALL", status: "RECOVERY_PENDING", dueInSec: null },
  /** 119(모의)에 자동 신고하고 접수까지 확인됨 */
  callAccepted: { type: "FALL", status: "ESCALATED_119", dueInSec: null, emergencyCall: { isAccepted: true } },
  /** 119로 넘어갔지만 접수가 확인되지 않음: "119에 자동 신고했습니다" 띠가 없다 */
  callNotAccepted: { type: "FALL", status: "ESCALATED_119", dueInSec: null, emergencyCall: { isAccepted: false } },
  /** 늦게 온 기록(감지 14:32 → 알림 15:10 꼴) */
  late: { type: "FALL", lateBySec: 38 * MIN },
  /** 복구 뒤 이어 간 사건 */
  resumed: { type: "FALL", resumed: true },
  /** 1·2차가 아닌 배정 담당자: 조치 버튼 대신 안내와 1·2차 이름 */
  viewOnly: { type: "FALL", canAct: false },
  /** 끝난 사건(대응 중이 아님): 바로 사건 기록 */
  record: { type: "FALL", status: "RESOLVED", timer: null, dueInSec: null, action: { actionType: "ON_SITE", by: "SELF", actedAgoSec: 3 * 3600 }, close: { closeMethod: "VISIT" } },
  /** 다른 담당자가 방금 오탐으로 끝냄(8분 전부터 아님): 119 신고를 누를 수 있는 시간이 남아 119 신고만 켜짐 */
  falseAlarmByOther: { type: "FALL", status: "DISMISSED", timer: null, dueInSec: null, action: { actionType: "FALSE_ALARM", by: "OTHER", actedAgoSec: 2 * MIN }, close: { closeMethod: "PHONE" } },
  /** 다른 담당자가 오탐으로 끝낸 지 119 신고를 누를 수 있는 시간이 거의 다 됨(곧 119 신고도 막힘) */
  falseAlarmEnding: { type: "FALL", status: "DISMISSED", timer: null, dueInSec: null, action: { actionType: "FALSE_ALARM", by: "OTHER", actedAgoSec: 9 * MIN }, close: { closeMethod: "PHONE" }, reopenInSec: 20 },
  /** 오탐으로 끝난 사건: 바로 사건 기록 */
  falseAlarm: { type: "FALL", status: "DISMISSED", timer: null, dueInSec: null, action: { actionType: "FALSE_ALARM", by: "OTHER", actedAgoSec: 3 * 3600 }, close: { closeMethod: "PHONE" } },
} as const satisfies Record<string, MockIncidentInit>;

export type IncidentScenarioName = keyof typeof INCIDENT_SCENARIOS;

/** 시나리오로 사건을 만듭니다(`overrides`로 일부를 바꿈). 사건 둘을 같이 보려면 두 번 부릅니다("다른 사건 n건"). */
export function startScenario(incidents: MockIncidents, name: IncidentScenarioName, overrides: MockIncidentInit = {}) {
  return incidents.create({ ...(INCIDENT_SCENARIOS[name] as MockIncidentInit), ...overrides });
}

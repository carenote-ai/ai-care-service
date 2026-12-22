// 사건 대응 화면(ST-020)·사건 기록 화면(ST-031)을 상태별로 보는 mock 자료(#131). 모두 가린 이름("홍○○")과 가상 값뿐입니다.
// 브라우저에서는 `__careAppMock.scenarios.start("acting")`처럼 부르고, 시험은 `server.incidents.create(INCIDENT_SCENARIOS.acting)`처럼 씁니다.
// 서버(#130)가 붙으면 이 파일은 `src/mocks/`와 함께 지웁니다.
import type { MockIncidentInit, MockIncidents } from "./mockServer.js";

const MIN = 60;

export const INCIDENT_SCENARIOS = {
  /** 진행 중: 조치 버튼 3개, 남은 시간 막대, 보호자 미확인 */
  active: { type: "FALL", dueInSec: 54, guardian: { isAlertEnabled: true } },
  /** 누움 확인 형태(F-INC-08): 남은 시간 막대 없이 "거실에서 12분째 누워 계십니다", 버튼 3개 */
  lyingCheck: { type: "LYING_LONG", camera: "거실", lyingMinutes: 12, score: null, dueInSec: 54, guardian: { isAlertEnabled: true } },
  /** 2차로 넘어감, 보호자가 확인함(확인 시각은 이 파일을 불러온 때) */
  second: { type: "FALL", status: "NOTIFYING_2ND", dueInSec: 40, guardian: { isAlertEnabled: true, readAt: new Date().toISOString() } },
  /** 카메라가 여러 대: 지금 좌표가 잡히는 카메라를 표시 */
  multiCamera: { type: "FALL", cameras: [{ label: "거실" }, { label: "침실", isTracking: true }] },
  /** 주소를 풀지 못함 */
  addressError: { type: "FALL", addressError: true },
  /** 도움 요청: 서버가 바로 119로 넘기고(`ESCALATED_119`) 접수까지 확인됨. 대상자 폰에서 보내 카메라가 없음(#1033) */
  help: { type: "HELP_REQUEST", status: "ESCALATED_119", timer: null, dueInSec: null, camera: null, emergencyCall: { isAccepted: true, trigger: "HELP_REQUEST" } },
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
  /** 119(모의) 자동 신고가 접수된 뒤 다른 담당자가 현장 대응으로 조치함(#374): "119 신고됨"과 자동 신고 띠가 남고 "119 신고" 버튼이 없음 */
  callAcceptedThenActed: { type: "FALL", status: "RESOLVED", timer: null, dueInSec: null, emergencyCall: { isAccepted: true }, action: { actionType: "ON_SITE", by: "OTHER" }, contactViewInSec: 42 * MIN },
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

/** 대시보드(`fixtures.ts`의 `mockDashboard`)와 같은 배정 대상자 셋 */
export const LIST_RECIPIENTS = [
  { recipientId: "10000000-0000-4000-8000-000000000001", recipientName: "홍○○" },
  { recipientId: "10000000-0000-4000-8000-000000000002", recipientName: "김○○" },
  { recipientId: "10000000-0000-4000-8000-000000000003", recipientName: "이○○" },
] as const;

/**
 * 사건 목록(ST-030, #133)을 눈으로 보는 자료: 진행 중 둘(하나는 상태를 볼 수 없음), 회복 확인 대기, 대응 중 하나,
 * 지난 사건 `pastCount`건(최신순, 종류·결과 분류·테스트 표시가 섞임), 배정되지 않은 대상자의 사건 하나.
 * 진행 중 사건도 긴급 창을 띄우지 않게 `silent`로 만듭니다. 브라우저에서 `__careAppMock.scenarios.seedList()`로 부릅니다.
 */
export function seedIncidentList(incidents: MockIncidents, pastCount = 45) {
  const [first, second, third] = LIST_RECIPIENTS;
  incidents.create({ ...INCIDENT_SCENARIOS.active, ...first, silent: true, detectedAgoSec: 4 * MIN });
  incidents.create({ ...INCIDENT_SCENARIOS.active, ...second, silent: true, detectedAgoSec: 9 * MIN, timer: "UNOBSERVED", dueInSec: 30 });
  incidents.create({ ...INCIDENT_SCENARIOS.recovery, ...third, silent: true, detectedAgoSec: 20 * MIN });
  incidents.create({ ...INCIDENT_SCENARIOS.acting, ...first, silent: true, detectedAgoSec: 30 * MIN });
  incidents.create({ ...INCIDENT_SCENARIOS.record, ...first, silent: true, isAssigned: false, recipientId: "10000000-0000-4000-8000-000000000099", recipientName: "배정 밖" });
  const outcomes = ["REAL_FALL", "FALSE_ALARM", "OTHER", null] as const;
  const types = ["FALL", "FALL", "HELP_REQUEST", "LYING_LONG"] as const;
  for (let i = 0; i < pastCount; i++) {
    const recipient = LIST_RECIPIENTS[i % LIST_RECIPIENTS.length]!;
    const falseAlarm = i % 3 === 1;
    incidents.create({
      ...(falseAlarm ? INCIDENT_SCENARIOS.falseAlarm : INCIDENT_SCENARIOS.record),
      ...recipient,
      type: types[i % types.length],
      silent: true,
      detectedAgoSec: 2 * 3600 + i * 7 * 3600,
      outcome: outcomes[i % outcomes.length],
      isTest: i % 7 === 3,
      camera: i % 2 === 0 ? "거실" : "안방",
    });
  }
}

/** 시나리오로 사건을 만듭니다(`overrides`로 일부를 바꿈). 사건 둘을 같이 보려면 두 번 부릅니다("다른 사건 n건"). */
export function startScenario(incidents: MockIncidents, name: IncidentScenarioName, overrides: MockIncidentInit = {}) {
  return incidents.create({ ...(INCIDENT_SCENARIOS[name] as MockIncidentInit), ...overrides });
}

import { describe, expect, it } from "vitest";
import { dashboardStateOf, isVisitFlagged, type OpenIncidentFact } from "./dashboard.rules.js";

// 대시보드 한 줄의 상태 색·배지·진행 중 사건을 정하는 규칙 (명세 04 F-MON-01 "상태 규칙", 06장 8-4, 이슈 #289).

const healthy = { total: 2, offline: 0, tooDark: 0 };
const at = (iso: string) => new Date(iso);

function incident(overrides: Partial<OpenIncidentFact> = {}): OpenIncidentFact {
  return {
    id: "b0a7b0a7-0000-4000-8000-000000000001",
    type: "FALL",
    status: "NOTIFYING_1ST",
    timerPhase: "READ",
    detectedAt: at("2026-12-08T05:32:41Z"),
    ...overrides,
  };
}

describe("dashboardStateOf — 상태 색·배지·진행 중 사건", () => {
  it("사건도 기기 문제도 없으면 정상이고 배지와 사건이 비어 있다", () => {
    expect(dashboardStateOf({ openIncidents: [], devices: healthy })).toEqual({ level: "NORMAL", badges: [], activeIncident: null });
  });

  it("기기가 하나도 없어도 정상이다(기기 끊김이 아니다)", () => {
    expect(dashboardStateOf({ openIncidents: [], devices: { total: 0, offline: 0, tooDark: 0 } })).toMatchObject({ level: "NORMAL", badges: [] });
  });

  it("진행 중인 낙상 사건은 위험이고 사건의 다음 동작을 싣는다", () => {
    const state = dashboardStateOf({ openIncidents: [incident()], devices: healthy });
    expect(state.level).toBe("DANGER");
    expect(state.badges).toEqual(["INCIDENT_ACTIVE"]);
    expect(state.activeIncident).toEqual({ id: "b0a7b0a7-0000-4000-8000-000000000001", type: "FALL", status: "NOTIFYING_1ST", nextPhase: "READ" });
  });

  it("도움 요청 사건도 위험이다", () => {
    expect(dashboardStateOf({ openIncidents: [incident({ type: "HELP_REQUEST", status: "ESCALATED_119", timerPhase: null })], devices: healthy })).toMatchObject({
      level: "DANGER",
      badges: ["ESCALATED_119"],
      activeIncident: { type: "HELP_REQUEST", nextPhase: null },
    });
  });

  it("상태를 볼 수 없음(UNOBSERVED)은 INCIDENT_UNOBSERVED이고 INCIDENT_ACTIVE와 겹치지 않는다", () => {
    const state = dashboardStateOf({ openIncidents: [incident({ status: "NOTIFYING_2ND", timerPhase: "UNOBSERVED" })], devices: healthy });
    expect(state.level).toBe("DANGER");
    expect(state.badges).toEqual(["INCIDENT_UNOBSERVED"]);
  });

  it("회복 확인 대기와 119 전환은 각자의 배지가 붙고 위험이다", () => {
    expect(dashboardStateOf({ openIncidents: [incident({ status: "RECOVERY_PENDING", timerPhase: null })], devices: healthy })).toMatchObject({
      level: "DANGER",
      badges: ["RECOVERY_PENDING"],
    });
    expect(dashboardStateOf({ openIncidents: [incident({ status: "ESCALATED_119", timerPhase: "CALL_RETRY" })], devices: healthy })).toMatchObject({
      level: "DANGER",
      badges: ["ESCALATED_119"],
      activeIncident: { nextPhase: "CALL_RETRY" },
    });
  });

  it("누움 확인 요청은 주의이고 LYING_CHECK 배지가 붙는다", () => {
    const state = dashboardStateOf({ openIncidents: [incident({ type: "LYING_LONG", status: "NOTIFYING_1ST", timerPhase: "READ" })], devices: healthy });
    expect(state).toMatchObject({ level: "CAUTION", badges: ["LYING_CHECK"], activeIncident: { type: "LYING_LONG" } });
  });

  it("낙상과 누움 확인 요청이 함께 있으면 위험이고 진행 중 사건은 낙상 쪽이다", () => {
    const lying = incident({ id: "b0a7b0a7-0000-4000-8000-000000000002", type: "LYING_LONG", detectedAt: at("2026-12-08T05:40:00Z") });
    const fall = incident({ status: "ESCALATED_119", timerPhase: null });
    const state = dashboardStateOf({ openIncidents: [lying, fall], devices: healthy });
    expect(state.level).toBe("DANGER");
    expect(state.badges).toEqual(["ESCALATED_119", "LYING_CHECK"]);
    expect(state.activeIncident?.id).toBe(fall.id);
  });

  it("같은 종류가 여러 건이면 가장 최근에 감지한 사건을 진행 중 사건으로 고른다", () => {
    const older = incident({ id: "b0a7b0a7-0000-4000-8000-0000000000a1", status: "RECOVERY_PENDING", timerPhase: null, detectedAt: at("2026-12-08T05:00:00Z") });
    const newer = incident({ id: "b0a7b0a7-0000-4000-8000-0000000000a2", detectedAt: at("2026-12-08T05:30:00Z") });
    expect(dashboardStateOf({ openIncidents: [older, newer], devices: healthy }).activeIncident?.id).toBe(newer.id);
  });

  it("기기가 끊겨 있으면 주의이고 DEVICE_OFFLINE 배지가 붙는다", () => {
    expect(dashboardStateOf({ openIncidents: [], devices: { total: 2, offline: 1, tooDark: 0 } })).toEqual({
      level: "CAUTION",
      badges: ["DEVICE_OFFLINE"],
      activeIncident: null,
    });
  });

  it("너무 어두운 기기는 배지만 붙고 색은 정상이다", () => {
    expect(dashboardStateOf({ openIncidents: [], devices: { total: 1, offline: 0, tooDark: 1 } })).toEqual({
      level: "NORMAL",
      badges: ["TOO_DARK"],
      activeIncident: null,
    });
  });

  it("사건과 기기 문제가 함께 있으면 배지는 계약의 순서로 모두 붙는다", () => {
    const state = dashboardStateOf({ openIncidents: [incident()], devices: { total: 3, offline: 1, tooDark: 1 } });
    expect(state.level).toBe("DANGER");
    expect(state.badges).toEqual(["INCIDENT_ACTIVE", "DEVICE_OFFLINE", "TOO_DARK"]);
  });

  it("오늘 안부확인 규칙 알림이 없으면 VISIT_FLAG를 만들지 않고, FALSE_CALL_WARNING은 만들지 않는다", () => {
    const state = dashboardStateOf({ openIncidents: [incident()], devices: { total: 3, offline: 1, tooDark: 1 } });
    expect(state.badges).not.toContain("VISIT_FLAG");
    expect(state.badges).not.toContain("FALSE_CALL_WARNING");
  });

  it("오늘 안부확인 규칙 알림이 있으면 주의이고 VISIT_FLAG 배지가 붙는다 (#161)", () => {
    expect(dashboardStateOf({ openIncidents: [], devices: healthy, hasVisitFlag: true })).toEqual({ level: "CAUTION", badges: ["VISIT_FLAG"], activeIncident: null });
  });

  it("규칙 알림과 낙상 사건이 함께 있으면 위험이 앞선다", () => {
    expect(dashboardStateOf({ openIncidents: [incident()], devices: healthy, hasVisitFlag: true })).toMatchObject({
      level: "DANGER",
      badges: ["INCIDENT_ACTIVE", "VISIT_FLAG"],
    });
  });
});

describe("isVisitFlagged — 오늘 안부확인의 규칙 알림 (F-VLOG-07, #161)", () => {
  const calm = { emotion: "STABLE", missedCallCount: null, voiceAbnormality: null };

  it("정서 '위기 언급'은 규칙 알림이다. '우울·고독'은 아니다", () => {
    expect(isVisitFlagged({ ...calm, emotion: "CRISIS_MENTION" })).toBe(true);
    expect(isVisitFlagged({ ...calm, emotion: "DEPRESSED_LONELY" })).toBe(false);
  });

  it("전화 미수신은 2회부터 규칙 알림이다", () => {
    expect(isVisitFlagged({ ...calm, missedCallCount: 1 })).toBe(false);
    expect(isVisitFlagged({ ...calm, missedCallCount: 2 })).toBe(true);
    expect(isVisitFlagged({ ...calm, missedCallCount: 3 })).toBe(true);
  });

  it("음성 이상은 '없음'이 아닌 값(발음 어눌·반응 지연·기타)이면 규칙 알림이다", () => {
    for (const value of ["SLURRED", "DELAYED", "OTHER"]) {
      expect(isVisitFlagged({ ...calm, voiceAbnormality: value })).toBe(true);
    }
    expect(isVisitFlagged({ ...calm, voiceAbnormality: "NONE" })).toBe(false);
  });

  it("아무 조건도 맞지 않으면 규칙 알림이 아니다", () => {
    expect(isVisitFlagged(calm)).toBe(false);
    expect(isVisitFlagged({ emotion: null, missedCallCount: null, voiceAbnormality: null })).toBe(false);
  });
});

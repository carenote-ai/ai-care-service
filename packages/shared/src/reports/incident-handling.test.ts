import { DailyReportContent, type DailyReportLlmOutput } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { buildDailyReportContent, type DailyIncident } from "./daily-content.js";
import { decideIncidentHandling, incidentLineText, kstIsoString, type IncidentHandlingInput } from "./incident-handling.js";

const base: IncidentHandlingInput = { status: "NOTIFYING_1ST", recheckResult: null, emergencyTrigger: null, actionTypes: [] };
const decide = (patch: Partial<IncidentHandlingInput>) => decideIncidentHandling({ ...base, ...patch });

describe("사건 처리 고르기", () => {
  it("119 접수가 있으면 접수 사유가 먼저다", () => {
    expect(decide({ status: "ESCALATED_119", emergencyTrigger: "NO_RESPONSE", actionTypes: ["ON_SITE"] })).toBe("CALL_119_NO_RESPONSE");
    expect(decide({ emergencyTrigger: "PUSH_FAILED" })).toBe("CALL_119_NO_RESPONSE");
    expect(decide({ emergencyTrigger: "MANUAL" })).toBe("CALL_119_MANUAL");
    expect(decide({ emergencyTrigger: "UNOBSERVED" })).toBe("CALL_119_UNOBSERVED");
    expect(decide({ emergencyTrigger: "HELP_REQUEST" })).toBe("CALL_119_HELP_REQUEST");
  });

  it("119 접수가 없으면 마지막 담당자 조치를 쓰고 ESCALATE_CHAIN은 건너뛴다", () => {
    expect(decide({ status: "RESOLVED", actionTypes: ["ON_SITE"] })).toBe("ON_SITE");
    expect(decide({ status: "DISMISSED", actionTypes: ["FALSE_ALARM"] })).toBe("FALSE_ALARM");
    expect(decide({ status: "RESOLVED", actionTypes: ["CALL_119"] })).toBe("CALL_119_MANUAL");
    expect(decide({ status: "RESOLVED", actionTypes: ["FALSE_ALARM", "ON_SITE", "ESCALATE_CHAIN"] })).toBe("ON_SITE");
    expect(decide({ actionTypes: ["ESCALATE_CHAIN"] })).toBe("PENDING");
  });

  it("조치가 없으면 오탐 종료 → 오탐 처리, 회복·조치 완료 → 회복 확인, 그 밖은 조치 전", () => {
    expect(decide({ status: "DISMISSED" })).toBe("FALSE_ALARM");
    expect(decide({ status: "RECOVERY_PENDING", recheckResult: "RECOVERED" })).toBe("RECOVERED");
    expect(decide({ status: "RESOLVED" })).toBe("RECOVERED");
    expect(decide({ status: "NOTIFYING_2ND", recheckResult: "DANGER_PERSISTS" })).toBe("PENDING");
    expect(decide({})).toBe("PENDING");
  });
});

describe("사건 한 줄", () => {
  it("한국 시각 · 종류 · 상태 · 처리", () => {
    const detectedAt = new Date("2026-12-09T05:57:30Z");
    expect(incidentLineText({ detectedAt, type: "FALL", status: "ESCALATED_119", handling: "CALL_119_NO_RESPONSE" })).toBe("14:57 낙상 의심 · 119 신고됨 · 담당자 무응답으로 자동 신고");
    expect(incidentLineText({ detectedAt, type: "HELP_REQUEST", status: "RESOLVED", handling: "ON_SITE" })).toBe("14:57 도움 요청 · 조치 완료 · 현장 대응");
    expect(incidentLineText({ detectedAt, type: "LYING_LONG", status: "NOTIFYING_1ST", handling: "PENDING" })).toBe("14:57 장시간 누움 · 진행 중 · 조치 전");
    expect(kstIsoString(detectedAt)).toBe("2026-12-09T14:57:30+09:00");
  });
});

describe("일일 리포트 본문의 사건", () => {
  const incidents: DailyIncident[] = [
    { id: "11111111-1111-4111-8111-111111111111", displayNo: "FALL-20261209-0001", type: "FALL", status: "ESCALATED_119", handling: "CALL_119_NO_RESPONSE", detectedAt: new Date("2026-12-09T05:57:00Z"), outcome: null, reportId: null },
    { id: "22222222-2222-4222-8222-222222222222", displayNo: "FALL-20261209-0002", type: "FALL", status: "DISMISSED", handling: "FALSE_ALARM", detectedAt: new Date("2026-12-09T07:10:00Z"), outcome: "FALSE_ALARM", reportId: null },
  ];
  const ai: DailyReportLlmOutput = {
    summaryLine: "요약",
    visitLogSummaries: [],
    anomalyTexts: [{ code: "INCIDENT_TODAY", text: "당일 사건이 있었습니다.", basis: [incidents[0]!.id] }],
    recommendations: [],
  };

  it("사건마다 다른 줄이고 AI 문장이 덮지 않는다. 사건 항목에 감지 시각·상태·처리가 실린다", () => {
    const { content, anomalies } = buildDailyReportContent({ date: "2026-12-09", recipientName: "가상대상자", visitLogs: [], incidents }, ai);
    expect(content.anomalies.map((a) => a.text)).toEqual(["14:57 낙상 의심 · 119 신고됨 · 담당자 무응답으로 자동 신고", "16:10 낙상 의심 · 오탐 종료 · 오탐 처리"]);
    expect(anomalies.map((a) => a.at)).toEqual(["2026-12-09T14:57:00+09:00", "2026-12-09T16:10:00+09:00"]);
    expect(content.incidents[0]).toMatchObject({ detectedAt: "2026-12-09T14:57:00+09:00", status: "ESCALATED_119", handling: "CALL_119_NO_RESPONSE" });
    expect(DailyReportContent.safeParse(content).success).toBe(true);
  });
});

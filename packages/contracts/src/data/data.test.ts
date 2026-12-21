import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ChatAnswer, ChatQuestionRequest } from "./chat.js";
import { Mock119Message } from "./mock-119.js";
import { DashboardItem, TimelineEntry } from "./monitoring.js";
import { AnomalyCode, DailyReportContent, DailyReportLlmOutput, IncidentReportContent } from "./report.js";

const id = () => randomUUID();
const at = "2026-12-08T14:32:41+09:00";

const daily = {
  header: { who: "…", when: "2026-12-07, 가동률 96%", where: ["거실", "안방"], what: "…", how: "카메라 감지 + 전화 안부확인 1회", why: "정기 안전지원(안부확인)" },
  summaryLine: { text: "…", source: "AI" },
  overallStatus: { activity: "NORMAL", health: "GOOD", meal: "CONFIRMED", mealCount: 2, medication: "TAKEN", emotion: "NO_RECORD" },
  activity: {
    postureMinutes: { standing: 192, sitting: 450, lying: 708, absent: 90 },
    byCamera: [{ deviceId: id(), label: "거실", activeMinutes: 480, uptimePct: 96, detectableMinutes: 1100 }],
    hourly: [{ hour: 0, activityIndex: 0.02 }],
    baseline: null,
  },
  visitLogs: [{ visitLogId: id(), serviceName: "안전지원-안부확인-전화 안부확인", startTime: "10:02", endTime: "10:12", durationMin: 10, workSummary: { text: "…", source: "AI" } }],
  anomalies: [{ code: "MEDICATION_MISSED", at: "10:02", refType: "VISIT_LOG", refId: id(), text: "…" }],
  incidents: [{ incidentId: id(), displayNo: "FALL-20261207-0002", type: "FALL", outcome: "FALSE_ALARM", reportId: null }],
  recommendations: [{ text: "…", basis: ["v-77"] }],
  guardian: { summaryLine: "…", recommendations: ["…"] },
};

describe("일일 케어 리포트 본문 (6장 8-1)", () => {
  it("명세 예시 모양을 읽고, 기록 없음은 NO_RECORD로 둔다", () => {
    expect(DailyReportContent.safeParse(daily).success).toBe(true);
  });

  it("postureMinutes는 묶음이 없는 날 null이고, 묶음이 있으면 0을 포함한 숫자다 (부록 B 358번)", () => {
    const zero = { standing: 0, sitting: 0, lying: 0, absent: 0 };
    expect(DailyReportContent.safeParse({ ...daily, activity: { ...daily.activity, postureMinutes: null } }).success).toBe(true);
    expect(DailyReportContent.safeParse({ ...daily, activity: { ...daily.activity, postureMinutes: zero } }).success).toBe(true);
    expect(DailyReportContent.safeParse({ ...daily, activity: { ...daily.activity, postureMinutes: undefined } }).success).toBe(false);
  });

  it("이상 소견 code는 11가지다 (부록 B 213번)", () => {
    expect(AnomalyCode.options).toHaveLength(11);
    expect(DailyReportContent.safeParse({ ...daily, anomalies: [{ ...daily.anomalies[0], code: "UNKNOWN_CODE" }] }).success).toBe(false);
  });

  it("baseline은 null이거나 { days, postureMinutesAvg, lyingRatio }다", () => {
    const baseline = { days: 7, postureMinutesAvg: { standing: 1, sitting: 2, lying: 3, absent: 4 }, lyingRatio: 0.4 };
    expect(DailyReportContent.safeParse({ ...daily, activity: { ...daily.activity, baseline } }).success).toBe(true);
    expect(DailyReportContent.safeParse({ ...daily, activity: { ...daily.activity, baseline: { days: 7 } } }).success).toBe(false);
  });

  it("사건 항목은 감지 시각·상태·처리를 실을 수 있다", () => {
    const incident = { ...daily.incidents[0], detectedAt: at, status: "ESCALATED_119", handling: "CALL_119_NO_RESPONSE" };
    expect(DailyReportContent.safeParse({ ...daily, incidents: [incident] }).success).toBe(true);
    expect(DailyReportContent.safeParse({ ...daily, incidents: [{ ...incident, handling: "UNKNOWN" }] }).success).toBe(false);
    expect(DailyReportContent.safeParse({ ...daily, incidents: [{ ...incident, detectedAt: "14:57" }] }).success).toBe(false);
  });

  it("감지 시각·상태·처리가 없는 옛 보고서도 읽는다", () => {
    expect(daily.incidents[0]).not.toHaveProperty("handling");
    expect(DailyReportContent.safeParse(daily).success).toBe(true);
  });
});

describe("사건 보고서 본문 키 (부록 B 216번)", () => {
  it("구성 0~7과 guardian 키가 있다", () => {
    expect(Object.keys(IncidentReportContent.shape)).toEqual(["summary", "agency", "recipient", "environment", "accident", "evidence", "judgement", "result", "guardian"]);
  });
});

describe("LLM 출력 (6장 8-2)", () => {
  it("형식이 맞지 않으면 거부한다", () => {
    expect(DailyReportLlmOutput.safeParse({ summaryLine: "…", visitLogSummaries: [], anomalyTexts: [], recommendations: [] }).success).toBe(true);
    expect(DailyReportLlmOutput.safeParse({ summaryLine: "…" }).success).toBe(false);
  });
});

describe("화면 응답 구조", () => {
  it("대시보드 항목 (8-4)", () => {
    const item = {
      id: id(),
      name: "가상대상자01",
      level: "DANGER",
      badges: ["INCIDENT_ACTIVE"],
      lastMotionAt: at,
      hasVisitLogToday: false,
      devices: { total: 2, offline: 0, tooDark: 0 },
      activeIncident: { id: id(), type: "FALL", status: "NOTIFYING_1ST", nextPhase: "READ" },
    };
    expect(DashboardItem.safeParse(item).success).toBe(true);
    expect(DashboardItem.safeParse({ ...item, badges: ["DELAYED"] }).success).toBe(false);
  });

  it("준비 중 대상자의 대시보드 항목은 activationMissing을 싣고, 운영 중 항목에는 칸이 없다 (8-4, 부록 B 356번, #953)", () => {
    const item = {
      id: id(),
      name: "가상대상자01",
      level: "NORMAL",
      badges: [],
      lastMotionAt: null,
      hasVisitLogToday: false,
      devices: { total: 0, offline: 0, tooDark: 0 },
      activeIncident: null,
    };
    expect(DashboardItem.parse(item).activationMissing).toBeUndefined();
    expect(DashboardItem.parse({ ...item, activationMissing: ["ASSIGNMENT", "ONLINE_DEVICE"] }).activationMissing).toEqual(["ASSIGNMENT", "ONLINE_DEVICE"]);
    expect(DashboardItem.safeParse({ ...item, activationMissing: ["NOPE"] }).success).toBe(false);
  });

  it("타임라인 줄 (8-6)", () => {
    expect(TimelineEntry.safeParse({ at, kind: "PUSH_SENT", source: "AUTO", detail: { step: 1 } }).success).toBe(true);
    expect(TimelineEntry.safeParse({ at, kind: "REALERT", source: "AUTO", detail: {} }).success).toBe(false);
  });
});

describe("모의 119 메시지 (8-7)", () => {
  it("허용한 필드 밖의 키(이름 등)가 있으면 거부한다", () => {
    const accept = { kind: "ACCEPT", displayNo: "FALL-20261208-0001", trigger: "NO_RESPONSE", detectedAt: at, retryCount: 0, adminLink: "/admin/AD-061" };
    expect(Mock119Message.safeParse(accept).success).toBe(true);
    expect(Mock119Message.safeParse({ ...accept, recipientName: "가상" }).success).toBe(false);
  });
});

describe("보고서 챗봇 응답 (8-8)", () => {
  it("answerType과 출처를 읽는다", () => {
    const answer = {
      answerType: "ANSWERED",
      sentences: [{ text: "…", sourceNos: [1] }],
      sources: [{ no: 1, reportId: id(), reportType: "DAILY", reportDate: "2026-12-07", section: 4, sectionName: "안부확인 기록" }],
      statisticsLink: false,
    };
    expect(ChatAnswer.safeParse(answer).success).toBe(true);
  });
  it("질문 요청은 500자까지, 범위는 recipientId와 reportId 중 하나만 받는다", () => {
    expect(ChatQuestionRequest.safeParse({ question: "어제 식사는?" }).success).toBe(true);
    expect(ChatQuestionRequest.safeParse({ question: "가".repeat(500), recipientId: id() }).success).toBe(true);
    expect(ChatQuestionRequest.safeParse({ question: "가".repeat(501) }).success).toBe(false);
    expect(ChatQuestionRequest.safeParse({ question: "   " }).success).toBe(false);
    expect(ChatQuestionRequest.safeParse({ question: "질문", recipientId: id(), reportId: id() }).success).toBe(false);
    expect(ChatQuestionRequest.safeParse({ question: "질문", history: [] }).success).toBe(false);
  });
});

import { StatisticsResponse } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { aggregateStatistics, closingOf, durationOf, type StatisticsIncidentRow } from "./statistics.aggregate.js";

// 이슈 #190 집계 규칙(DB 없이). 합계·이어 간 사건·응답 시간·오탐률을 확인합니다.

const t = (sec: number) => new Date(Date.UTC(2026, 11, 10, 0, 0, 0) + sec * 1000);
const period = { from: "2026-12-01T00:00:00+09:00", to: "2026-12-20T00:00:00+09:00" };

const row = (overrides: Partial<StatisticsIncidentRow> = {}): StatisticsIncidentRow => ({
  type: "FALL",
  status: "RESOLVED",
  outcome: null,
  escalatedAt: null,
  currentStep: 1,
  closeMethod: "VISIT",
  sentAt: t(0),
  firstReadAt: null,
  firstActionAt: null,
  isResumed: false,
  ...overrides,
});

describe("단계별 종료 칸 옮기기", () => {
  it("끝난 사건은 끝난 단계, 119로 넘어간 사건은 CALL_119, 진행 중은 OPEN", () => {
    expect(closingOf(row({ currentStep: 1 }))).toBe("FIRST_STEP");
    expect(closingOf(row({ status: "DISMISSED", currentStep: 2 }))).toBe("SECOND_STEP");
    expect(closingOf(row({ status: "ESCALATED_119", currentStep: 2 }))).toBe("CALL_119");
    expect(closingOf(row({ status: "RESOLVED", escalatedAt: t(5), currentStep: 2 }))).toBe("CALL_119");
    expect(closingOf(row({ status: "RESOLVED", closeMethod: "CALL_119" }))).toBe("CALL_119");
    for (const status of ["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING"] as const) expect(closingOf(row({ status }))).toBe("OPEN");
  });
});

describe("시간 분포", () => {
  it("값이 없으면 count 0과 null, 있으면 평균·중앙값(홀수·짝수)", () => {
    expect(durationOf([])).toEqual({ count: 0, averageSec: null, medianSec: null });
    expect(durationOf([10, 30, 20])).toEqual({ count: 3, averageSec: 20, medianSec: 20 });
    expect(durationOf([10, 20, 30, 100])).toEqual({ count: 4, averageSec: 40, medianSec: 25 });
  });
});

describe("집계", () => {
  it("사건이 없으면 모두 0과 null이고 계약 형식이다", () => {
    const result = aggregateStatistics(period, [], []);
    expect(result.incidents).toMatchObject({ total: 0, resumedCount: 0, falseAlarmRate: null });
    expect(result.closing.OPEN).toEqual({ count: 0, ratio: null });
    expect(StatisticsResponse.safeParse(result).success).toBe(true);
  });

  it("종료 칸의 합이 전체 사건 수와 같고 결과는 UNCLASSIFIED까지 합이 맞다 (완료 조건 4)", () => {
    const rows = [
      row(),
      row({ status: "DISMISSED", currentStep: 2, outcome: "FALSE_ALARM" }),
      row({ status: "ESCALATED_119", currentStep: 2, outcome: "REAL_FALL" }),
      row({ status: "NOTIFYING_1ST" }),
      row({ type: "HELP_REQUEST", status: "NOTIFYING_2ND", currentStep: 2 }),
      row({ type: "LYING_LONG", outcome: "OTHER" }),
    ];
    const result = aggregateStatistics(period, rows, []);
    const closed = result.closing.FIRST_STEP.count + result.closing.SECOND_STEP.count + result.closing.CALL_119.count + result.closing.OPEN.count;
    expect(closed).toBe(result.incidents.total);
    expect(result.incidents.total).toBe(6);
    expect(result.closing).toMatchObject({ FIRST_STEP: { count: 2 }, SECOND_STEP: { count: 1 }, CALL_119: { count: 1 }, OPEN: { count: 2 } });
    expect(result.incidents.byType).toEqual({ FALL: 4, HELP_REQUEST: 1, LYING_LONG: 1 });
    expect(result.incidents.byOutcome).toEqual({ REAL_FALL: 1, FALSE_ALARM: 1, OTHER: 1, UNCLASSIFIED: 3 });
    expect(StatisticsResponse.safeParse(result).success).toBe(true);
  });

  it("오탐률은 분류한 사건 가운데 오탐 비율이다. 분류한 것이 없으면 null", () => {
    expect(aggregateStatistics(period, [row(), row()], []).incidents.falseAlarmRate).toBeNull();
    const rows = [row({ outcome: "FALSE_ALARM" }), row({ outcome: "FALSE_ALARM" }), row({ outcome: "REAL_FALL" }), row()];
    expect(aggregateStatistics(period, rows, []).incidents.falseAlarmRate).toBeCloseTo(2 / 3);
  });

  it("이어 간 사건은 따로 세고 응답 시간에서 빠지되 종료 칸·종류에는 들어간다 (완료 조건 3)", () => {
    const rows = [
      row({ firstReadAt: t(20), firstActionAt: t(60) }),
      row({ firstReadAt: t(40), firstActionAt: t(100) }),
      row({ isResumed: true, firstReadAt: t(9000), firstActionAt: t(9999) }),
    ];
    const result = aggregateStatistics(period, rows, []);
    expect(result.incidents).toMatchObject({ total: 3, resumedCount: 1 });
    expect(result.responseTimes.sentToRead).toEqual({ count: 2, averageSec: 30, medianSec: 30 });
    expect(result.responseTimes.sentToAction).toEqual({ count: 2, averageSec: 80, medianSec: 80 });
    expect(result.closing.FIRST_STEP.count).toBe(3);
  });

  it("발송·열람·조치 시각이 없는 사건은 그 응답 시간 건수에서 빠진다", () => {
    const rows = [row({ sentAt: null, firstReadAt: t(5) }), row({ firstReadAt: null, firstActionAt: t(30) })];
    const result = aggregateStatistics(period, rows, []);
    expect(result.responseTimes.sentToRead.count).toBe(0);
    expect(result.responseTimes.sentToAction.count).toBe(1);
  });

  it("보고서 승인까지 걸린 시간은 생성 → 승인", () => {
    const result = aggregateStatistics(period, [row()], [{ createdAt: t(0), approvedAt: t(600) }, { createdAt: t(0), approvedAt: t(1200) }]);
    expect(result.reportApproval).toEqual({ count: 2, averageSec: 900, medianSec: 900 });
  });
});

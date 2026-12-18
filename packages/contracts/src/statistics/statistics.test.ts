import { describe, expect, it } from "vitest";
import { IncidentOutcome, IncidentType } from "../enums/index.js";
import { StatisticsCountByOutcome, StatisticsCountByType, StatisticsQuery, StatisticsResponse } from "./index.js";

// 사건·응답 통계 `GET /statistics` 형식 (명세 F-MON-04, 이슈 #190).

const from = "2026-12-01T00:00:00+09:00";
const to = "2026-12-08T00:00:00+09:00";
const share = (count: number, ratio: number | null) => ({ count, ratio });
const empty = { count: 0, averageSec: null, medianSec: null };

const response = {
  period: { from, to },
  incidents: {
    total: 4,
    byType: { FALL: 3, HELP_REQUEST: 1, LYING_LONG: 0 },
    byOutcome: { REAL_FALL: 1, FALSE_ALARM: 2, OTHER: 0, UNCLASSIFIED: 1 },
    resumedCount: 1,
    falseAlarmRate: 2 / 3,
  },
  responseTimes: { sentToRead: { count: 2, averageSec: 20, medianSec: 20 }, sentToAction: empty },
  closing: { FIRST_STEP: share(2, 0.5), SECOND_STEP: share(1, 0.25), CALL_119: share(0, 0), OPEN: share(1, 0.25) },
  reportApproval: empty,
};

describe("`StatisticsQuery`", () => {
  it("`from`·`to`가 모두 있어야 하고 `from`이 `to`보다 앞서야 한다", () => {
    expect(StatisticsQuery.safeParse({ from, to }).success).toBe(true);
    expect(StatisticsQuery.safeParse({ from }).success).toBe(false);
    expect(StatisticsQuery.safeParse({ from: to, to: from }).success).toBe(false);
    expect(StatisticsQuery.safeParse({ from, to: from }).success).toBe(false);
  });

  it("오프셋 없는 시각은 받지 않는다", () => {
    expect(StatisticsQuery.safeParse({ from: "2026-12-01T00:00:00", to }).success).toBe(false);
  });
});

describe("`StatisticsResponse`", () => {
  it("명세의 집계 항목(종류·결과별 수, 오탐률, 응답 시간, 단계별 종료, 보고서 승인 시간)과 이어 간 사건 수를 받는다", () => {
    expect(StatisticsResponse.safeParse(response).success).toBe(true);
  });

  it("건수가 없으면 평균·중앙값·비율·오탐률은 `null`이다", () => {
    const zero = {
      ...response,
      incidents: {
        total: 0,
        byType: { FALL: 0, HELP_REQUEST: 0, LYING_LONG: 0 },
        byOutcome: { REAL_FALL: 0, FALSE_ALARM: 0, OTHER: 0, UNCLASSIFIED: 0 },
        resumedCount: 0,
        falseAlarmRate: null,
      },
      responseTimes: { sentToRead: empty, sentToAction: empty },
      closing: { FIRST_STEP: share(0, null), SECOND_STEP: share(0, null), CALL_119: share(0, null), OPEN: share(0, null) },
    };
    expect(StatisticsResponse.safeParse(zero).success).toBe(true);
  });

  it("비율이 0~1을 벗어나거나 음수 건수는 받지 않는다", () => {
    expect(StatisticsResponse.safeParse({ ...response, incidents: { ...response.incidents, falseAlarmRate: 1.2 } }).success).toBe(false);
    expect(StatisticsResponse.safeParse({ ...response, closing: { ...response.closing, OPEN: share(-1, 0) } }).success).toBe(false);
  });

  it("합계가 어긋난 응답은 받지 않는다(종류·결과·종료 단계의 합 = 전체, 이어 간 사건 ≤ 전체, 응답 시간 건수 ≤ 전체 − 이어 간)", () => {
    const bad = (patch: object) => StatisticsResponse.safeParse(patch).success;
    expect(bad({ ...response, incidents: { ...response.incidents, byType: { FALL: 3, HELP_REQUEST: 2, LYING_LONG: 0 } } })).toBe(false);
    expect(bad({ ...response, incidents: { ...response.incidents, byOutcome: { REAL_FALL: 1, FALSE_ALARM: 2, OTHER: 0, UNCLASSIFIED: 0 } } })).toBe(false);
    expect(bad({ ...response, closing: { ...response.closing, OPEN: share(2, 0.5) } })).toBe(false);
    expect(bad({ ...response, incidents: { ...response.incidents, resumedCount: 5 } })).toBe(false);
    expect(bad({ ...response, responseTimes: { ...response.responseTimes, sentToRead: { count: 4, averageSec: 1, medianSec: 1 } } })).toBe(false);
  });

  it("종류·결과 키는 enum과 같다", () => {
    expect(Object.keys(StatisticsCountByType.shape).sort()).toEqual([...IncidentType.options].sort());
    expect(Object.keys(StatisticsCountByOutcome.shape).sort()).toEqual([...IncidentOutcome.options, "UNCLASSIFIED"].sort());
  });
});

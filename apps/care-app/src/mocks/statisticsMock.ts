import type { StatisticsResponse } from "@ai-care/contracts";

/** 개발 서버 대역 `GET /statistics` 응답. 가상 숫자이고 합계 규칙(종류·결과·종료 단계의 합 = 전체)을 지킵니다. */
export function mockStatistics(from: string, to: string): StatisticsResponse {
  return {
    period: { from, to },
    incidents: {
      total: 12,
      byType: { FALL: 8, HELP_REQUEST: 3, LYING_LONG: 1 },
      byOutcome: { REAL_FALL: 3, FALSE_ALARM: 6, OTHER: 1, UNCLASSIFIED: 2 },
      resumedCount: 1,
      falseAlarmRate: 0.6,
    },
    responseTimes: {
      sentToRead: { count: 10, averageSec: 34.5, medianSec: 28 },
      sentToAction: { count: 9, averageSec: 188, medianSec: 150 },
    },
    closing: {
      FIRST_STEP: { count: 7, ratio: 7 / 12 },
      SECOND_STEP: { count: 3, ratio: 3 / 12 },
      CALL_119: { count: 1, ratio: 1 / 12 },
      OPEN: { count: 1, ratio: 1 / 12 },
    },
    reportApproval: { count: 5, averageSec: 5400, medianSec: 3600 },
  };
}

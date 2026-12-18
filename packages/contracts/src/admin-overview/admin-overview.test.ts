import { describe, expect, it } from "vitest";
import { AdminOverviewQuery, AdminOverviewResponse } from "./index.js";

// 관리자 개요 `GET /admin/overview` 형식 (명세 F-ADM-01, 이슈 #191).

const response = {
  today: { from: "2026-12-18T00:00:00+09:00", to: "2026-12-19T00:00:00+09:00" },
  includeTest: false,
  incidents: {
    total: 3,
    byStatus: { NOTIFYING_1ST: 1, NOTIFYING_2ND: 0, RECOVERY_PENDING: 0, ESCALATED_119: 1, RESOLVED: 1, DISMISSED: 0 },
    inProgress: 1,
    resumedCount: 0,
    overdueCount: 0,
  },
  devices: { online: 4, offline: 1 },
  pendingSignupCount: 2,
  failedPushCount: 0,
  queueBacklogCount: null,
  assignees: { unreachableCount: 1, inactiveCount: 0 },
  dailyReportBatch: { targetDate: "2026-12-17", total: 5, created: 5, ratio: 1 },
  lastRestartResult: { at: "2026-12-18T09:00:00+09:00", republishedTimerCount: 0, resumedIncidentCount: 0, createdReportJobCount: 5 },
};

describe("`AdminOverviewQuery`", () => {
  it("`includeTest`가 없으면 `false`(테스트 사건을 뺌)다", () => {
    expect(AdminOverviewQuery.parse({})).toEqual({ includeTest: false });
  });
  it("쿼리 문자열 `true`·`false`를 받는다", () => {
    expect(AdminOverviewQuery.parse({ includeTest: "true" })).toEqual({ includeTest: true });
    expect(AdminOverviewQuery.parse({ includeTest: "false" })).toEqual({ includeTest: false });
    expect(AdminOverviewQuery.safeParse({ includeTest: "yes" }).success).toBe(false);
  });
});

describe("`AdminOverviewResponse`", () => {
  it("예시 응답의 키가 허용 목록과 같고 이름·전화·주소·ID 칸이 없다", () => {
    const keys = (o: object, prefix = ""): string[] =>
      Object.entries(o).flatMap(([k, v]) => (v && typeof v === "object" ? [prefix + k, ...keys(v, `${prefix}${k}.`)] : [prefix + k]));
    const all = keys(AdminOverviewResponse.parse(response));
    expect(all.filter((k) => /name|phone|address|(^|\.)id$|Id(s)?$/i.test(k))).toEqual([]);
    expect(all).toEqual(keys(response));
  });
  it("명세의 표시 항목을 모두 받는다", () => {
    expect(AdminOverviewResponse.safeParse(response).success).toBe(true);
  });
  it("재기동 기록·배치가 없으면 `null`을 받는다", () => {
    expect(AdminOverviewResponse.safeParse({ ...response, dailyReportBatch: null, lastRestartResult: null }).success).toBe(true);
  });
  it("상태별 사건 수의 합이 `total`과 다르면 거절한다", () => {
    const bad = { ...response, incidents: { ...response.incidents, total: 4 } };
    expect(AdminOverviewResponse.safeParse(bad).success).toBe(false);
  });
  it("음수·소수 건수는 거절한다", () => {
    expect(AdminOverviewResponse.safeParse({ ...response, pendingSignupCount: -1 }).success).toBe(false);
    expect(AdminOverviewResponse.safeParse({ ...response, failedPushCount: 1.5 }).success).toBe(false);
  });
});

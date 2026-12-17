import { describe, expect, it } from "vitest";
import { clipExpiresAt } from "./clip-retention.js";

// 이슈 #639: 사건 직전 10초 좌표의 보존 기한. 보존 정리 작업과 API `isExpired`가 같이 씁니다.

const DAY_MS = 24 * 60 * 60 * 1000;
const retention = { clip_after_report_day: 30, clip_max_after_close_day: 90 };
const closedAt = new Date("2026-10-01T00:00:00.000Z");
const plusDays = (from: Date, days: number) => new Date(from.getTime() + days * DAY_MS);

describe("clipExpiresAt (#639)", () => {
  it("보고서가 없으면 종료 뒤 30일", () => {
    expect(clipExpiresAt({ closedAt, reportApprovedAt: null }, retention)).toEqual(plusDays(closedAt, 30));
  });

  it("보고서가 승인 전이어도 종료 뒤 30일 (승인 전 값은 보고서 없음과 같다)", () => {
    expect(clipExpiresAt({ closedAt, reportApprovedAt: null }, retention)).toEqual(plusDays(closedAt, 30));
  });

  it("승인되면 승인 뒤 30일", () => {
    const approvedAt = plusDays(closedAt, 3);
    expect(clipExpiresAt({ closedAt, reportApprovedAt: approvedAt }, retention)).toEqual(plusDays(approvedAt, 30));
  });

  it("종료 80일 뒤 승인되면 90일째 (최장 기간)", () => {
    expect(clipExpiresAt({ closedAt, reportApprovedAt: plusDays(closedAt, 80) }, retention)).toEqual(plusDays(closedAt, 90));
  });

  it("승인이 종료 60일 뒤면 승인 뒤 30일과 최장 기간이 같다", () => {
    expect(clipExpiresAt({ closedAt, reportApprovedAt: plusDays(closedAt, 60) }, retention)).toEqual(plusDays(closedAt, 90));
  });

  it("진행 중(끝난 시각 없음)이고 승인도 없으면 정해지지 않는다", () => {
    expect(clipExpiresAt({ closedAt: null, reportApprovedAt: null }, retention)).toBeNull();
  });

  it("끝난 시각을 모르고 승인만 있으면 승인 뒤 30일", () => {
    const approvedAt = new Date("2026-11-01T00:00:00.000Z");
    expect(clipExpiresAt({ closedAt: null, reportApprovedAt: approvedAt }, retention)).toEqual(plusDays(approvedAt, 30));
  });

  it("설정 값을 따른다", () => {
    expect(clipExpiresAt({ closedAt, reportApprovedAt: plusDays(closedAt, 10) }, { clip_after_report_day: 7, clip_max_after_close_day: 14 })).toEqual(plusDays(closedAt, 14));
  });
});

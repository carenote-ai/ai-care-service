import { describe, expect, it } from "vitest";
import { addDays, isPastDailyBatchTime, kstDateOf, kstInstant, msUntilNextDailyBatch } from "./schedule-time.js";
import { backfillDates } from "../reports/daily-schedule.js";

// 이슈 #153 할 일 2: 일일 리포트 배치 시각과 보충 날짜 계산. 시각은 한국 시간(+9시간, 서머타임 없음)입니다.

describe("일일 리포트 배치 시각 계산 (#153)", () => {
  it("UTC 15:00 이후는 한국 시간으로 다음 날이다", () => {
    expect(kstDateOf(new Date("2026-12-10T14:59:59Z"))).toBe("2026-12-10");
    expect(kstDateOf(new Date("2026-12-10T15:00:00Z"))).toBe("2026-12-11");
  });

  it("한국 시간 10:00은 UTC 01:00이다", () => {
    expect(kstInstant("2026-12-10", "10:00").toISOString()).toBe("2026-12-10T01:00:00.000Z");
    expect(kstInstant("2026-12-10", "00:00").toISOString()).toBe("2026-12-09T15:00:00.000Z");
  });

  it("시각 형식이 HH:mm이 아니면 던진다", () => {
    expect(() => kstInstant("2026-12-10", "9:00")).toThrow();
    expect(() => kstInstant("2026-12-10", "25:00")).toThrow();
  });

  it("배치 시각 전에는 지나지 않았고, 시각부터는 지났다", () => {
    expect(isPastDailyBatchTime(new Date("2026-12-10T00:59:59Z"), "10:00")).toBe(false);
    expect(isPastDailyBatchTime(new Date("2026-12-10T01:00:00Z"), "10:00")).toBe(true);
    expect(isPastDailyBatchTime(new Date("2026-12-10T14:59:59Z"), "10:00")).toBe(true);
  });

  it("다음 배치까지: 오늘 시각 전이면 오늘, 지났으면 내일", () => {
    expect(msUntilNextDailyBatch(new Date("2026-12-10T00:00:00Z"), "10:00")).toBe(60 * 60 * 1000);
    expect(msUntilNextDailyBatch(new Date("2026-12-10T01:00:00Z"), "10:00")).toBe(24 * 60 * 60 * 1000);
  });

  it("날짜를 더하면 달과 해를 넘긴다", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("보충 날짜는 전날부터 7일, 오래된 날짜부터다", () => {
    expect(backfillDates("2026-12-10", 7)).toEqual(["2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09"]);
  });
});

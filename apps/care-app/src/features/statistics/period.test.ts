import { describe, expect, it } from "vitest";
import { formatDuration, formatRatio, kstDate, periodQuery, presetRange } from "./period.js";

describe("통계 기간", () => {
  it("한국 시간 날짜를 구한다(UTC 15시 이후는 다음 날)", () => {
    expect(kstDate(new Date("2026-12-17T14:59:00Z"))).toBe("2026-12-17");
    expect(kstDate(new Date("2026-12-17T15:00:00Z"))).toBe("2026-12-18");
  });

  it("날짜 범위는 끝 날짜의 다음 날 0시까지(미만)로 바꾼다", () => {
    expect(periodQuery("2026-12-01", "2026-12-07")).toEqual({ from: "2026-12-01T00:00:00+09:00", to: "2026-12-08T00:00:00+09:00" });
    expect(periodQuery("2026-12-31", "2026-12-31").to).toBe("2027-01-01T00:00:00+09:00");
  });

  it("미리 정한 기간은 오늘을 포함한다", () => {
    const now = new Date("2026-12-18T03:00:00Z");
    expect(presetRange("today", now)).toEqual({ fromDate: "2026-12-18", toDate: "2026-12-18" });
    expect(presetRange("week", now)).toEqual({ fromDate: "2026-12-12", toDate: "2026-12-18" });
    expect(presetRange("month", now)).toEqual({ fromDate: "2026-11-19", toDate: "2026-12-18" });
  });
});

describe("표시 형식", () => {
  it("시간을 읽기 쉽게 바꾼다", () => {
    expect(formatDuration(null)).toBe("-");
    expect(formatDuration(45)).toBe("45초");
    expect(formatDuration(125)).toBe("2분 5초");
    expect(formatDuration(3600)).toBe("1시간");
    expect(formatDuration(3900)).toBe("1시간 5분");
  });

  it("비율을 퍼센트로 바꾼다", () => {
    expect(formatRatio(null)).toBe("-");
    expect(formatRatio(0.5)).toBe("50%");
    expect(formatRatio(1 / 3)).toBe("33.3%");
  });
});

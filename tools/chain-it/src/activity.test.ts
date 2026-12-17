import { describe, expect, it } from "vitest";
import { diffMinutes, expectedMinutes, kstDate, SEED_HOUR_MINUTES, sentHourStarts } from "./activity.js";

describe("활동 요약 각본의 기대값 (#117)", () => {
  it("지금 바로 앞의 끝난 1시간부터 거슬러 보낸 시각을 고른다", () => {
    const starts = sentHourStarts(new Date("2026-12-17T06:25:00Z"), 3);
    expect(starts.map((d) => d.toISOString())).toEqual(["2026-12-17T03:00:00.000Z", "2026-12-17T04:00:00.000Z", "2026-12-17T05:00:00.000Z"]);
  });

  it("한국 시간 날짜로 나눈다", () => {
    expect(kstDate(new Date("2026-12-16T14:59:59Z"))).toBe("2026-12-16");
    expect(kstDate(new Date("2026-12-16T15:00:00Z"))).toBe("2026-12-17");
  });

  it("24시간분 가운데 그 날짜에 든 시간만큼 1시간 모양을 곱한다", () => {
    // 한국 시간 15:25 → 어제 15시~오늘 14시. 오늘은 0~14시 15시간
    const starts = sentHourStarts(new Date("2026-12-17T06:25:00Z"), 24);
    expect(expectedMinutes(starts, "2026-12-17")).toEqual({
      standing: SEED_HOUR_MINUTES.standing * 15,
      sitting: SEED_HOUR_MINUTES.sitting * 15,
      lying: SEED_HOUR_MINUTES.lying * 15,
      absent: SEED_HOUR_MINUTES.absent * 15,
    });
    expect(expectedMinutes(starts, "2026-12-16").lying).toBe(SEED_HOUR_MINUTES.lying * 9);
  });

  it("1시간 모양은 60분이다", () => {
    const { standing, sitting, lying, absent } = SEED_HOUR_MINUTES;
    expect(standing + sitting + lying + absent).toBe(60);
  });

  it("다른 자세만 기대→실제로 알린다", () => {
    expect(diffMinutes(SEED_HOUR_MINUTES, { ...SEED_HOUR_MINUTES })).toEqual([]);
    expect(diffMinutes(SEED_HOUR_MINUTES, { ...SEED_HOUR_MINUTES, lying: 19 })).toEqual(["lying 20→19"]);
    expect(diffMinutes(SEED_HOUR_MINUTES, null)).toHaveLength(4);
  });
});

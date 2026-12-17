import { describe, expect, it } from "vitest";
import { disconnectedHours } from "./activity.service.js";

const HOUR = 3_600_000;
const day = Date.parse("2026-12-10T00:00:00+09:00");
const input = { dayStart: day, at: day + 24 * HOUR, sinceMs: day, thresholdMs: 90_000 };
/** `from`시부터 `to`시까지 30초마다 */
const beats = (from: number, to: number) => Array.from({ length: (to - from) * 120 + 1 }, (_, i) => day + from * HOUR + i * 30_000);
const marked = (flags: boolean[]) => flags.flatMap((flag, hour) => (flag ? [hour] : []));

describe("활동 요약의 끊김 시간 (F-DEV-04)", () => {
  it("heartbeat가 하루 내내 있으면 끊긴 시가 없다", () => {
    expect(marked(disconnectedHours(beats(0, 24), input))).toEqual([]);
  });

  it("기준보다 길게 빈 구간이 걸친 시만 끊김이다", () => {
    const times = beats(0, 24).filter((t) => !(t > day + 5 * HOUR + 600_000 && t < day + 5 * HOUR + 900_000));
    expect(marked(disconnectedHours(times, input))).toEqual([5]);
  });

  it("다 지나지 않은 시와 기기를 등록하기 전은 판정하지 않는다", () => {
    const flags = disconnectedHours([], { ...input, sinceMs: day + 10 * HOUR, at: day + 12 * HOUR + 60_000 });
    expect(marked(flags)).toEqual([10, 11]);
  });
});

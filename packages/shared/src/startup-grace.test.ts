import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStartupGrace } from "./startup-grace.js";

describe("재기동 유예", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T09:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("켜진 직후 180초 동안은 참이고 그 뒤는 거짓이다", () => {
    const grace = createStartupGrace();
    expect(grace.isWithinGrace(180)).toBe(true);
    vi.advanceTimersByTime(179_000);
    expect(grace.isWithinGrace(180)).toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(grace.isWithinGrace(180)).toBe(false);
    vi.advanceTimersByTime(3_600_000);
    expect(grace.isWithinGrace(180)).toBe(false);
  });

  it("프로세스마다 자기 켜진 시각이 기준이다", () => {
    const first = createStartupGrace();
    vi.advanceTimersByTime(100_000);
    const second = createStartupGrace();
    vi.advanceTimersByTime(100_000);
    expect(first.isWithinGrace(180)).toBe(false);
    expect(second.isWithinGrace(180)).toBe(true);
  });

  it("켜진 시각을 알려 준다", () => {
    expect(createStartupGrace().startedAt.toISOString()).toBe("2026-12-07T09:00:00.000Z");
  });

  it("0 이하나 숫자가 아닌 초는 유예가 아니다", () => {
    const grace = createStartupGrace();
    expect(grace.isWithinGrace(0)).toBe(false);
    expect(grace.isWithinGrace(-1)).toBe(false);
    expect(grace.isWithinGrace(Number.NaN)).toBe(false);
  });
});

// 이슈 #183 검토 지적: 남은 시간 0에서 서버가 같은 만료 시각을 주면(기기 시계가 빠름) 0:00에 멈추지 않고 몇 초 간격으로 다시 묻는다.
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ZERO_RECHECK_INTERVAL_MS, ZERO_RECHECK_MAX, useZeroRecheck } from "./useZeroRecheck.js";

const AT = "2026-12-08T05:00:30.000Z";
const T = Date.parse(AT);

function setup(initial: { expiresAt: string | null; remainingSec: number | null; nowMs: number }) {
  const recheck = vi.fn();
  const hook = renderHook((p: typeof initial) => useZeroRecheck(p.expiresAt, p.remainingSec, p.nowMs, recheck), { initialProps: initial });
  return { recheck, rerender: hook.rerender };
}

describe("useZeroRecheck", () => {
  it("남은 시간이 0보다 크면 묻지 않는다", () => {
    const { recheck } = setup({ expiresAt: AT, remainingSec: 5, nowMs: T - 5000 });
    expect(recheck).not.toHaveBeenCalled();
  });

  it("0이 되면 바로 한 번 묻고, 같은 시각이 남아 있으면 간격마다 다시 묻다가 횟수에서 멈춘다", () => {
    const { recheck, rerender } = setup({ expiresAt: AT, remainingSec: 0, nowMs: T });
    expect(recheck).toHaveBeenCalledTimes(1);
    rerender({ expiresAt: AT, remainingSec: 0, nowMs: T + 1000 });
    expect(recheck).toHaveBeenCalledTimes(1);
    for (let i = 1; i <= ZERO_RECHECK_MAX + 2; i++) rerender({ expiresAt: AT, remainingSec: 0, nowMs: T + i * ZERO_RECHECK_INTERVAL_MS });
    expect(recheck).toHaveBeenCalledTimes(ZERO_RECHECK_MAX);
  });

  it("만료 시각이 바뀌면(연장) 그 시각에서 다시 센다", () => {
    const { recheck, rerender } = setup({ expiresAt: AT, remainingSec: 0, nowMs: T });
    const next = new Date(T + 600_000).toISOString();
    rerender({ expiresAt: next, remainingSec: 0, nowMs: T + 600_000 });
    expect(recheck).toHaveBeenCalledTimes(2);
  });
});

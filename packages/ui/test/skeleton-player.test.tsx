// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SkeletonPlayer, type SkeletonPlayerClip } from "../src/index.js";

const lm = Array.from({ length: 33 }, () => [0.5, 0.5, 0.9] as const);
const clip = (id: string, label: string): SkeletonPlayerClip => ({ id, label, fps: 10, frames: [0, 100, 200].map((t) => ({ t, lm })) });

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const shownAt = () => screen.getByRole("img").getAttribute("data-t");
const pass = (ms: number) => act(() => void vi.advanceTimersByTime(ms));

describe("SkeletonPlayer", () => {
  it("열면 바로 재생하고 끝나면 처음부터 되풀이한다", () => {
    render(<SkeletonPlayer label="낙상 직전 10초" clips={[clip("a", "거실")]} />);
    expect(shownAt()).toBe("0");
    pass(100);
    expect(shownAt()).toBe("100");
    pass(100);
    expect(shownAt()).toBe("200");
    pass(100);
    expect(shownAt()).toBe("0");
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("일시정지하면 멈추고, 다시 보기는 처음부터 재생한다", () => {
    render(<SkeletonPlayer label="낙상 직전 10초" clips={[clip("a", "거실")]} />);
    pass(100);
    fireEvent.click(screen.getByRole("button", { name: "일시정지" }));
    pass(500);
    expect(shownAt()).toBe("100");
    fireEvent.click(screen.getByRole("button", { name: "다시 보기" }));
    expect(shownAt()).toBe("0");
    expect(screen.getByRole("button", { name: "일시정지" })).toBeTruthy();
  });

  it("카메라가 두 대면 탭으로 바꾼다", () => {
    render(<SkeletonPlayer label="낙상 직전 10초" clips={[clip("a", "거실"), clip("b", "침실")]} />);
    fireEvent.click(screen.getByRole("tab", { name: "침실" }));
    expect(screen.getByRole("img").getAttribute("aria-label")).toBe("침실 관절 움직임");
  });
});

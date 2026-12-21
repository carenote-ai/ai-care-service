// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LiveSkeleton, SkeletonPlayer, type SkeletonPlayerClip } from "../src/index.js";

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

  it("넘어진 때 앞 5초 + 뒤 5초 클립은 넘어진 때 뒤 5초까지 재생한 뒤에 처음으로 돌아간다", () => {
    // 감지 앱이 재서 보낸 fps(14.7)를 서버가 반올림해 15로 저장하므로 프레임 간격과 fps가 조금 어긋난 경우입니다.
    const times = Array.from({ length: 148 }, (_, i) => Math.round((i * 1000) / 14.7));
    const long: SkeletonPlayerClip = { id: "a", label: "거실", fps: 15, frames: times.map((t) => ({ t, lm })) };
    render(<SkeletonPlayer label="낙상 전후 10초" clips={[long]} />);
    const seen = new Set<number>();
    let loopedAt: number | null = null;
    let last = -1;
    for (let elapsed = 0; elapsed < 12_000 && loopedAt === null; elapsed += 1000 / 15) {
      const t = Number(shownAt());
      if (t < last) loopedAt = last;
      seen.add(t);
      last = t;
      pass(1000 / 15);
    }
    expect(loopedAt).toBe(times.at(-1));
    expect(times.at(-1)).toBeGreaterThan(9_900);
    // 넘어진 때(5초) 뒤 프레임이 모두 한 번씩 보인다
    expect(times.filter((t) => t > 5_000).every((t) => seen.has(t))).toBe(true);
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

describe("LiveSkeleton (실시간 좌표, #184)", () => {
  const cameras = [
    { id: "a", label: "거실", lm, note: "마지막 수신 2초 전" },
    { id: "b", label: "침실", lm: null, note: "마지막 수신 9초 전" },
  ];

  it("좌표가 아직 없으면 안내 문구만 보인다", () => {
    render(<LiveSkeleton label="실시간 스켈레톤" cameras={[]} emptyText="좌표를 기다리는 중입니다" />);
    expect(screen.getByText("좌표를 기다리는 중입니다")).toBeTruthy();
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("카메라가 한 대면 탭 없이 마지막 수신 문구와 함께 그리고, 재생 버튼은 없다", () => {
    render(<LiveSkeleton label="실시간 스켈레톤" cameras={[cameras[0]!]} emptyText="-" />);
    expect(screen.getByRole("img", { name: "거실 관절 움직임" })).toBeTruthy();
    expect(screen.getByText("마지막 수신 2초 전")).toBeTruthy();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.queryByRole("button", { name: "일시정지" })).toBeNull();
  });

  it("카메라가 여러 대면 탭으로 바꾸고, 사람이 잡히지 않은 카메라(lm null)는 빈 화면이다", () => {
    render(<LiveSkeleton label="실시간 스켈레톤" cameras={cameras} emptyText="-" />);
    expect(screen.getAllByRole("tab").map((t) => t.textContent)).toEqual(["거실", "침실"]);
    fireEvent.click(screen.getByRole("tab", { name: "침실" }));
    expect(screen.getByText("마지막 수신 9초 전")).toBeTruthy();
    expect(document.querySelectorAll(".cn-skeleton-body ellipse, .cn-skeleton-body path")).toHaveLength(0);
  });

  it("새 좌표는 카메라마다 앞방향으로 다듬어 그리고, 같은 좌표로 다시 그려도 보정이 더 나가지 않는다(#1005)", () => {
    /** 머리(코·귀)가 `x`에 있는 사람. 어깨·골반이 있어야 모양을 그립니다. */
    const person = (x: number) => {
      const p: Array<readonly [number, number, number]> = Array.from({ length: 33 }, () => [0.5, 0.5, 0.9] as const);
      for (const i of [0, 7, 8]) p[i] = [x, 0.1, 0.9];
      p[11] = [0.4, 0.3, 0.9];
      p[12] = [0.6, 0.3, 0.9];
      p[23] = [0.45, 0.6, 0.9];
      p[24] = [0.55, 0.6, 0.9];
      return p;
    };
    const headX = () => Number(document.querySelector(".cn-skeleton-body ellipse")!.getAttribute("cx"));
    const at = (x: number, receivedAtMs: number) => [{ id: "a", label: "거실", lm: person(x), note: "-", receivedAtMs }];
    const view = render(<LiveSkeleton label="실시간 스켈레톤" cameras={at(0.5, 1000)} emptyText="-" />);
    expect(headX()).toBeCloseTo(37.5, 5);
    const next = at(0.52, 1066);
    view.rerender(<LiveSkeleton label="실시간 스켈레톤" cameras={next} emptyText="-" />);
    const smoothed = headX();
    expect(smoothed).toBeGreaterThan(37.5);
    expect(smoothed).toBeLessThan(0.52 * 75);
    view.rerender(<LiveSkeleton label="실시간 스켈레톤" cameras={[...next]} emptyText="-" />);
    expect(headX()).toBe(smoothed);
  });
});

// 긴급 창이 뜰 때의 소리와 진동. 소리를 못 내도(자동 재생 제한 등) 창은 뜹니다.
import { describe, expect, it, vi } from "vitest";
import { createWebAlertFeedback } from "./feedback.js";

function fakeAudio(state: "running" | "suspended" = "running") {
  const oscillator = { type: "", frequency: { value: 0 }, connect: vi.fn(), start: vi.fn(), stop: vi.fn() };
  const gain = { gain: { value: 0, setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn() }, connect: vi.fn() };
  const context = {
    state,
    currentTime: 0,
    destination: {},
    createOscillator: vi.fn(() => oscillator),
    createGain: vi.fn(() => gain),
    resume: vi.fn(async () => {}),
    close: vi.fn(),
  };
  return { context, oscillator };
}

describe("createWebAlertFeedback", () => {
  it("소리를 내고 진동을 시킨다", () => {
    const { context, oscillator } = fakeAudio();
    const vibrate = vi.fn(() => true);
    const feedback = createWebAlertFeedback({ createAudioContext: () => context as never, vibrate });
    feedback.alert();
    expect(context.createOscillator).toHaveBeenCalled();
    expect(oscillator.start).toHaveBeenCalled();
    expect(oscillator.stop).toHaveBeenCalled();
    expect(vibrate).toHaveBeenCalledTimes(1);
  });

  it("오디오가 멈춰 있으면(자동 재생 제한) 풀어 보고 소리를 낸다", () => {
    const { context, oscillator } = fakeAudio("suspended");
    createWebAlertFeedback({ createAudioContext: () => context as never, vibrate: () => true }).alert();
    expect(context.resume).toHaveBeenCalled();
    expect(oscillator.start).toHaveBeenCalled();
  });

  it("오디오나 진동을 쓸 수 없어도 오류 없이 지나간다", () => {
    const feedback = createWebAlertFeedback({ createAudioContext: () => null, vibrate: undefined });
    expect(() => feedback.alert()).not.toThrow();
    const throwing = createWebAlertFeedback({
      createAudioContext: () => {
        throw new Error("denied");
      },
      vibrate: () => {
        throw new Error("denied");
      },
    });
    expect(() => throwing.alert()).not.toThrow();
  });

  it("오디오 장치는 한 번만 만든다", () => {
    const { context } = fakeAudio();
    const create = vi.fn(() => context as never);
    const feedback = createWebAlertFeedback({ createAudioContext: create, vibrate: () => true });
    feedback.alert();
    feedback.alert();
    expect(create).toHaveBeenCalledTimes(1);
  });
});

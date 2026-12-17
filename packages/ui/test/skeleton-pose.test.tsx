import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SkeletonPlayer } from "../src/components/SkeletonPlayer.js";
import { correctFrames, figureOf, FOOT_DEADBAND, FOOT_MAX_RATIO, HOLD_MS, MIN_CONFIDENCE, SPIKE_MIN, type PoseJoint } from "../src/components/skeleton-pose.js";

// 직전 좌표 재생의 화면 표시용 보정과 사람 모양(12/16 사용자 요청: 발끝 떨림, 사람 윤곽 / 12/17: 튀는 점·발 떨림만 보정, 날렵한 윤곽).

const JOINTS = 33;
/** 모든 관절이 같은 점·신뢰도인 프레임 */
const pose = (x: number, y: number, c = 0.9): PoseJoint[] => Array.from({ length: JOINTS }, () => [x, y, c] as const);
/** 서 있는 사람 하나(관절 번호는 MediaPipe Pose) */
function standing(dx = 0): PoseJoint[] {
  const lm = pose(0.5, 0.5);
  const set = (i: number, x: number, y: number) => (lm[i] = [x + dx, y, 0.9]);
  set(0, 0.5, 0.12);
  set(7, 0.47, 0.12);
  set(8, 0.53, 0.12);
  set(11, 0.42, 0.25);
  set(12, 0.58, 0.25);
  set(13, 0.4, 0.38);
  set(14, 0.6, 0.38);
  set(15, 0.39, 0.5);
  set(16, 0.61, 0.5);
  set(23, 0.45, 0.55);
  set(24, 0.55, 0.55);
  set(25, 0.45, 0.72);
  set(26, 0.55, 0.72);
  set(27, 0.45, 0.9);
  set(28, 0.55, 0.9);
  set(31, 0.47, 0.93);
  set(32, 0.57, 0.93);
  return lm;
}

describe("correctFrames (화면 표시용 좌표 보정)", () => {
  it("혼자 튄 점만 앞뒤 값으로 바꾸고, 나머지 점은 받은 값 그대로 둔다", () => {
    const frames = Array.from({ length: 10 }, (_, i) => ({ t: i * 100, lm: standing() }));
    frames[5]!.lm[15] = [0.39 + SPIKE_MIN * 3, 0.5, 0.9];
    const corrected = correctFrames(frames);
    expect(corrected[5]!.points[15]).toEqual([0.39, 0.5]);
    expect(corrected[5]!.points[13]).toEqual([0.4, 0.38]);
  });

  it("빠르게 넘어지는 움직임은 평균 내지 않아 늦어지지 않는다", () => {
    // 어깨(11)가 0.3초 동안 화면의 절반을 내려감(10fps)
    const ys = [0.25, 0.25, 0.25, 0.25, 0.4, 0.58, 0.75, 0.75, 0.75, 0.75];
    const frames = ys.map((y, i) => {
      const lm = standing();
      lm[11] = [0.42, y, 0.9];
      return { t: i * 100, lm };
    });
    expect(correctFrames(frames).map((f) => f.points[11]![1])).toEqual(ys);
  });

  it("발목·발끝의 작은 떨림은 직전 자리에 두고, 큰 움직임은 바로 따라간다", () => {
    const frames = Array.from({ length: 8 }, (_, i) => {
      const lm = standing();
      lm[27] = [0.45, 0.9 + (i % 2 === 0 ? 0 : FOOT_DEADBAND / 2), 0.9];
      return { t: i * 100, lm };
    });
    frames[7]!.lm[27] = [0.45, 0.9 + FOOT_DEADBAND * 2, 0.9];
    const ys = correctFrames(frames).map((f) => f.points[27]![1]);
    expect(new Set(ys.slice(0, 7))).toEqual(new Set([0.9]));
    expect(ys[7]).toBeCloseTo(0.9 + FOOT_DEADBAND * 2);
  });

  it("발끝이 발목에서 종아리보다 너무 멀면 당긴다", () => {
    const lm = standing();
    lm[31] = [0.45, 1.0, 0.9]; // 발목(0.9)에서 0.1, 종아리 길이 0.18의 40%(0.072)보다 멂
    const toe = correctFrames([{ t: 0, lm }])[0]!.points[31]!;
    expect(toe[1] - 0.9).toBeCloseTo(0.18 * FOOT_MAX_RATIO);
  });

  it("신뢰도가 기준보다 낮은 점은 쓰지 않는다", () => {
    const frames = [0, 100, 200].map((t) => ({ t, lm: pose(0.5, 0.5) }));
    frames[1]!.lm[0] = [0.9, 0.9, MIN_CONFIDENCE - 0.1];
    expect(correctFrames(frames)[1]!.points[0]).toEqual([0.5, 0.5]);
  });

  it("믿을 만한 값이 끊기면 잠깐은 마지막 값을 이어 보이고, 오래 끊기면 그리지 않는다", () => {
    const frames = Array.from({ length: 20 }, (_, i) => ({ t: i * 100, lm: pose(0.5, 0.5, i < 3 ? 0.9 : 0.1) }));
    const points = correctFrames(frames).map((f) => f.points[0]);
    // 마지막 믿을 만한 값은 t=200, 그 뒤 HOLD_MS 동안만 이어 보임
    expect(points[2 + HOLD_MS / 100]).not.toBeNull();
    expect(points[3 + HOLD_MS / 100]).toBeNull();
  });
});

describe("figureOf (사람 모양)", () => {
  it("머리·몸통·팔다리와 손발 띠를 만들고, 얼굴·손가락 점은 쓰지 않는다", () => {
    const points = correctFrames([{ t: 0, lm: standing() }])[0]!.points;
    const figure = figureOf(points, [75, 100]);
    expect(figure.head).not.toBeNull();
    expect(figure.torso).toHaveLength(4);
    // 목 1 + 어깨 1 + 골반 1 + 몸통 옆 2 + 한쪽(위팔·아래팔·손·허벅지·종아리·발 6) × 2
    expect(figure.limbs).toHaveLength(17);
    // 관절 점: 팔꿈치·손목·무릎·발목 × 2 + 머리 + 어깨 2 + 골반 2
    expect(figure.joints).toHaveLength(13);
  });

  it("몸 크기는 카메라 거리를 따른다(가까우면 두껍게)", () => {
    const far = figureOf(correctFrames([{ t: 0, lm: standing() }])[0]!.points, [75, 100]);
    const near = figureOf(correctFrames([{ t: 0, lm: standing() }])[0]!.points, [150, 200]);
    expect(near.head!.r).toBeCloseTo(far.head!.r * 2);
  });

  it("어깨·골반을 못 보면 아무것도 그리지 않는다", () => {
    const lm = standing();
    for (const i of [11, 12, 23, 24]) lm[i] = [0.5, 0.5, 0.1];
    const figure = figureOf(correctFrames([{ t: 0, lm }])[0]!.points, [75, 100]);
    expect(figure.limbs).toHaveLength(0);
    expect(figure.head).toBeNull();
  });
});

describe("SkeletonPlayer 사람 모양 그리기", () => {
  it("윤곽(띠)과 연한 뼈대 선을 함께 그린다", () => {
    const frames = Array.from({ length: 5 }, (_, i) => ({ t: i * 100, lm: standing(i * 0.01) }));
    const { container } = render(<SkeletonPlayer label="낙상 직전 10초" clips={[{ id: "a", label: "거실", fps: 10, frames }]} />);
    expect(container.querySelectorAll(".cn-skeleton-body path").length).toBeGreaterThan(10);
    expect(container.querySelectorAll(".cn-skeleton-bones path").length).toBeGreaterThan(3);
    expect(container.querySelector("filter")?.id).toMatch(/^cn-skeleton-outline-/);
  });
});

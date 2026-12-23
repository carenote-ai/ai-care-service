import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SkeletonPlayer } from "../src/components/SkeletonPlayer.js";
import { clipBodyUnit, correctFrames, createLiveSmoother, figureOf, FOOT_DEADBAND, FOOT_MAX_RATIO, HOLD_MS, LIVE_RESET_MS, MIN_CONFIDENCE, ONE_EURO, SPIKE_MIN, type PoseJoint } from "../src/components/skeleton-pose.js";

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

  it("빠르게 넘어지는 움직임은 거의 늦어지지 않는다", () => {
    // 어깨(11)가 0.3초 동안 화면의 절반을 내려감(10fps)
    const ys = [0.25, 0.25, 0.25, 0.25, 0.4, 0.58, 0.75, 0.75, 0.75, 0.75];
    const frames = ys.map((y, i) => {
      const lm = standing();
      lm[11] = [0.42, y, 0.9];
      return { t: i * 100, lm };
    });
    const out = correctFrames(frames).map((f) => f.points[11]![1]);
    // 반을 넘는 프레임이 원본과 같고, 넘어지기 전·누운 뒤 값은 원본과 거의 같다
    expect(out.findIndex((y) => y > 0.5)).toBe(ys.findIndex((y) => y > 0.5));
    expect(out[0]).toBeCloseTo(0.25, 2);
    expect(out.at(-1)).toBeCloseTo(0.75, 2);
  });

  it("넘어지는 중에 시작하는 클립도 첫 프레임과 끝 프레임은 받은 좌표 그대로다", () => {
    // 첫 0.4초 동안 어깨(11)가 화면의 절반을 내려가고 그 뒤 가만히 있음(15fps). 예전에는 첫 프레임을 튄 점으로 보고
    // 뒤 두 프레임의 가운데(0.375)로 바꿔, 재생을 시작하면 사람이 받은 좌표와 다른 높이에서 멈췄다가 떨어지는 것처럼 보였습니다.
    const ys = Array.from({ length: 30 }, (_, i) => 0.25 + Math.min(1, (i * 1000) / 15 / 400) * 0.5);
    const frames = ys.map((y, i) => {
      const lm = standing();
      lm[11] = [0.42, y, 0.9];
      return { t: (i * 1000) / 15, lm };
    });
    const out = correctFrames(frames).map((f) => f.points[11]!);
    expect(out[0]).toEqual([0.42, 0.25]);
    expect(out.at(-1)).toEqual([0.42, 0.75]);
    // 떨어지는 동안에도 받은 좌표에서 화면의 3% 안에 있다
    out.slice(0, 8).forEach((p, i) => expect(Math.abs(p[1] - ys[i]!)).toBeLessThan(0.03));
  });

  it("클립 끝에서 빠르게 움직여도 튄 점으로 보지 않는다", () => {
    const ys = [0.25, 0.25, 0.25, 0.25, 0.25, 0.25, 0.25, 0.4, 0.55];
    const frames = ys.map((y, i) => {
      const lm = standing();
      lm[11] = [0.42, y, 0.9];
      return { t: i * 100, lm };
    });
    expect(correctFrames(frames).at(-1)!.points[11]).toEqual([0.42, 0.55]);
  });

  it("한쪽 이웃만 있는 점은 받은 값 그대로 둔다", () => {
    const frames = Array.from({ length: 10 }, (_, i) => ({ t: i * 100, lm: standing() }));
    frames[0]!.lm[15] = [0.39 + SPIKE_MIN * 3, 0.5, 0.9];
    expect(correctFrames(frames)[0]!.points[15]).toEqual([0.39 + SPIKE_MIN * 3, 0.5]);
  });

  it("앞 프레임이 조금 튄 뒤 끊겨도, 끊김 옆 점을 받은 적 없는 자리로 옮기지 않는다", () => {
    // 무릎(25) x: 0.50, 0.50, 0.56(튐), 0.50, 그다음 끊김. 예전에는 마지막 0.50이 0.62로 그려졌습니다(#1106).
    const xs = [0.5, 0.5, 0.56, 0.5, null, null];
    const frames = xs.map((x, i) => {
      const lm = standing();
      lm[25] = [x ?? 0.5, 0.72, x === null ? 0.1 : 0.9];
      return { t: i * 100, lm };
    });
    expect(Math.abs(correctFrames(frames)[3]!.points[25]![0] - 0.5)).toBeLessThan(0.01);
  });

  it("가만히 있을 때의 잔떨림은 가라앉힌다", () => {
    // 골반(23)이 프레임마다 화면의 0.6%씩 오락가락함(15fps)
    const frames = Array.from({ length: 30 }, (_, i) => {
      const lm = standing();
      lm[23] = [0.45 + (i % 2 === 0 ? 0 : 0.006), 0.55, 0.9];
      return { t: (i * 1000) / 15, lm };
    });
    const xs = correctFrames(frames).map((f) => f.points[23]![0]);
    const swing = Math.max(...xs.slice(5, -5)) - Math.min(...xs.slice(5, -5));
    expect(swing).toBeLessThan(0.006 / 3);
  });

  it("발목의 작은 떨림은 무시하고, 큰 움직임은 따라간다", () => {
    const frames = Array.from({ length: 14 }, (_, i) => {
      const lm = standing();
      lm[27] = [0.45, 0.9 + (i % 2 === 0 ? 0 : FOOT_DEADBAND / 2), 0.9];
      return { t: i * 100, lm };
    });
    // 0.5초부터 발을 화면의 약 5% 옮김
    for (const f of frames.slice(5)) f.lm[27] = [0.45, 0.9 + FOOT_DEADBAND * 4, 0.9];
    const ys = correctFrames(frames).map((f) => f.points[27]![1]);
    // 옮기기 2프레임 전(t=300)부터는 뒤로 거른 값이 큰 움직임을 조금 앞당겨 보이므로 그 앞 3프레임만 봅니다.
    expect(Math.max(...ys.slice(0, 3)) - Math.min(...ys.slice(0, 3))).toBeLessThan(FOOT_DEADBAND / 4);
    expect(ys[0]).toBe(0.9);
    expect(ys[9]).toBeGreaterThan(0.9 + FOOT_DEADBAND * 3);
  });

  it("발끝이 발목에서 종아리보다 너무 멀면 당긴다", () => {
    const lm = standing();
    lm[31] = [0.45, 1.0, 0.9]; // 발목(0.9)에서 0.1, 종아리 길이 0.18의 40%(0.072)보다 멂
    const toe = correctFrames([{ t: 0, lm }])[0]!.points[31]!;
    expect(toe[1] - 0.9).toBeCloseTo(0.18 * FOOT_MAX_RATIO);
  });

  /** 앞 20프레임은 서 있고(종아리 0.18), 뒤 4프레임은 종아리가 0.02로 짧게 보이는 클립의 마지막 프레임 점 */
  const lastOfShortCalf = (toe: PoseJoint) =>
    correctFrames(
      Array.from({ length: 24 }, (_, i) => {
        const lm = standing();
        if (i >= 20) {
          lm[25] = [0.5, 0.78, 0.9];
          lm[27] = [0.5, 0.8, 0.9];
          lm[31] = toe;
        }
        return { t: i * 100, lm };
      }),
    ).at(-1)!.points;

  it("종아리가 짧게 보이는 프레임에서도 발끝은 클립 종아리 길이 기준으로만 당기고 방향은 그대로다", () => {
    // 기준 0.18 × 0.4 = 0.072. 발끝이 0.06 떨어져 있으면 받은 자리 그대로(예전에는 0.008까지 끌려감, #1106)
    const near = lastOfShortCalf([0.56, 0.8, 0.9]);
    // 발 떨림 규칙(`FOOT_DEADBAND`) 때문에 받은 값과 그만큼까지 다를 수 있다
    expect(Math.hypot(near[31]![0] - 0.56, near[31]![1] - 0.8)).toBeLessThan(FOOT_DEADBAND);
    // 0.15 떨어져 있으면 0.072까지만 당기고 옆으로 뻗은 방향은 남는다
    const far = lastOfShortCalf([0.65, 0.8, 0.9]);
    const [dx, dy] = [far[31]![0] - far[27]![0], far[31]![1] - far[27]![1]];
    expect(Math.hypot(dx, dy)).toBeCloseTo(0.18 * FOOT_MAX_RATIO, 2);
    expect(dx).toBeGreaterThan(Math.abs(dy) * 3);
  });

  it("무릎과 발목이 함께 보인 프레임이 없으면 발끝을 당기지 않는다", () => {
    const lm = standing();
    lm[25] = [0.45, 0.72, 0.1];
    lm[31] = [0.45, 1.0, 0.9];
    expect(correctFrames([{ t: 0, lm }])[0]!.points[31]).toEqual([0.45, 1.0]);
  });

  it("무릎만 끊기고 발목이 새 값을 받으면 옛 무릎을 그리지 않고, 발목까지 끊겨도 되살리지 않는다", () => {
    // 넘어지며 발목(27)이 (0.50, 0.85)에서 (0.78, 0.76)으로 옮겨가는 동안 무릎(25)은 끊김(#1106). 마지막 프레임은 다리가 모두 끊김.
    const ankles = [[0.5, 0.85], [0.5, 0.85], [0.64, 0.8], [0.78, 0.76], [0.78, 0.76]] as const;
    const frames = ankles.map(([x, y], i) => {
      const lm = standing();
      lm[25] = [0.5, 0.7, i < 2 ? 0.9 : 0.1];
      lm[27] = [x, y, i < 4 ? 0.9 : 0.1];
      if (i === 4) for (const j of [23, 29, 31]) lm[j] = [0.5, 0.5, 0.1];
      return { t: i * 100, lm };
    });
    const out = correctFrames(frames);
    expect(out[1]!.points[25]).not.toBeNull();
    expect(out[2]!.points[25]).toBeNull();
    expect(out[3]!.points[25]).toBeNull();
    expect(out[3]!.points[27]).not.toBeNull();
    expect(out[4]!.points[27]).not.toBeNull();
    expect(out[4]!.points[25]).toBeNull();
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

describe("createLiveSmoother (실시간 좌표 앞방향 보정, #1005)", () => {
  /** 받은 순서대로 넣고 관절 하나의 결과를 모읍니다. */
  const run = (frames: ReadonlyArray<{ t: number; lm: PoseJoint[] }>, joint: number) => {
    const smoother = createLiveSmoother();
    return frames.map((f) => smoother.push(f.t, f.lm).points[joint]);
  };

  it("가만히 있을 때의 잔떨림은 가라앉힌다(재생 보정 시험과 같은 입력)", () => {
    // 골반(23)이 프레임마다 화면의 0.6%씩 오락가락함(15fps)
    const frames = Array.from({ length: 30 }, (_, i) => {
      const lm = standing();
      lm[23] = [0.45 + (i % 2 === 0 ? 0 : 0.006), 0.55, 0.9];
      return { t: (i * 1000) / 15, lm };
    });
    const xs = run(frames, 23).map((p) => p![0]);
    const swing = Math.max(...xs.slice(10)) - Math.min(...xs.slice(10));
    expect(swing).toBeLessThan(0.006 / 3);
  });

  it("ONE_EURO 값으로 앞방향만 거른다(다음 프레임을 보지 않음)", () => {
    // 둘째 프레임에서 손목(15)이 조금 움직임. 첫 프레임은 받은 값, 둘째는 One Euro 한 걸음 값이고 셋째 프레임과 상관없다.
    const t1 = 1000 / 15;
    const second = (third: number) =>
      run(
        [0, 0.01, third].map((dx, i) => {
          const lm = standing();
          lm[15] = [0.39 + dx, 0.5, 0.9];
          return { t: i * t1, lm };
        }),
        15,
      );
    const a = second(0.01);
    const b = second(0.3);
    expect(a[0]).toEqual([0.39, 0.5]);
    expect(a[1]).toEqual(b[1]);
    const dt = t1 / 1000;
    const alpha = (hz: number) => 1 / (1 + 1 / (2 * Math.PI * hz * dt));
    const speed = 0.01 / dt;
    expect(a[1]![0]).toBeCloseTo(0.39 + alpha(ONE_EURO.MIN_CUTOFF_HZ + ONE_EURO.SPEED_GAIN * speed) * 0.01, 10);
  });

  it("빠르게 넘어지는 움직임은 크게 늦어지지 않는다", () => {
    // 어깨(11)가 0.3초 동안 화면의 절반을 내려감(10fps)
    const ys = [0.25, 0.25, 0.25, 0.25, 0.4, 0.58, 0.75, 0.75, 0.75, 0.75, 0.75, 0.75];
    const frames = ys.map((y, i) => {
      const lm = standing();
      lm[11] = [0.42, y, 0.9];
      return { t: i * 100, lm };
    });
    const out = run(frames, 11).map((p) => p![1]);
    // 앞방향만 거르므로 반을 넘는 때가 원본보다 한 프레임(0.1초) 넘게 늦지 않고, 누운 뒤 0.3초 안에 원본에 거의 닿는다
    expect(out.findIndex((y) => y > 0.5)).toBeLessThanOrEqual(ys.findIndex((y) => y > 0.5) + 1);
    expect(out[0]).toBe(0.25);
    expect(out[9]).toBeCloseTo(0.75, 2);
  });

  it(`프레임이 ${LIVE_RESET_MS}ms 넘게 끊기면 보정 상태를 버리고 받은 값에서 새로 시작한다`, () => {
    const at = (t: number, x: number) => {
      const lm = standing();
      lm[15] = [x, 0.5, 0.9];
      return { t, lm };
    };
    const smoother = createLiveSmoother();
    smoother.push(0, at(0, 0.39).lm);
    smoother.push(100, at(100, 0.39).lm);
    // 1초 이내로 끊기면 이어서 거르므로 받은 값과 다르다
    expect(smoother.push(100 + LIVE_RESET_MS, at(0, 0.6).lm).points[15]![0]).not.toBe(0.6);
    // 1초 넘게 끊기면 받은 값 그대로다
    expect(smoother.push(100 + 2 * LIVE_RESET_MS + 1, at(0, 0.2).lm).points[15]).toEqual([0.2, 0.5]);
  });

  it("같은 시각이나 앞 시각의 프레임은 넣지 않고 앞 결과를 돌려준다", () => {
    const smoother = createLiveSmoother();
    const first = smoother.push(1000, standing());
    expect(smoother.push(1000, standing(0.1))).toBe(first);
    expect(smoother.push(900, standing(0.1))).toBe(first);
  });

  it("신뢰도가 기준보다 낮은 관절은 그리지 않는다", () => {
    const lm = standing();
    lm[13] = [0.4, 0.38, MIN_CONFIDENCE - 0.1];
    expect(createLiveSmoother().push(0, lm).points[13]).toBeNull();
  });

  it("어깨 폭이 떨려도 몸 굵기는 최근 프레임의 중앙값 하나로 고정된다", () => {
    const smoother = createLiveSmoother();
    const heads: number[] = [];
    const free: number[] = [];
    for (let i = 0; i < 9; i += 1) {
      const lm = standing();
      const wobble = i % 2 === 0 ? 0 : 0.02;
      lm[11] = [0.42 - wobble, 0.25, 0.9];
      lm[12] = [0.58 + wobble, 0.25, 0.9];
      const frame = smoother.push(i * 1000, lm);
      if (i < 4) continue;
      heads.push(figureOf(frame.points, [75, 100], smoother.bodyUnit([75, 100])).head!.r);
      free.push(figureOf(frame.points, [75, 100]).head!.r);
    }
    // 프레임마다 재면 어깨 폭 따라 굵기가 오락가락하지만, 최근 프레임의 중앙값은 그보다 훨씬 덜 바뀐다
    const range = (xs: number[]) => Math.max(...xs) - Math.min(...xs);
    expect(range(free)).toBeGreaterThan(0);
    expect(range(heads)).toBeLessThan(range(free) / 2);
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

  it("클립 하나에서는 어깨 폭이 떨려도 몸 굵기를 하나로 고정한다", () => {
    const frames = Array.from({ length: 9 }, (_, i) => {
      const lm = standing();
      const wobble = i % 2 === 0 ? 0 : 0.02;
      lm[11] = [0.42 - wobble, 0.25, 0.9];
      lm[12] = [0.58 + wobble, 0.25, 0.9];
      return { t: i * 1000, lm };
    });
    const corrected = correctFrames(frames);
    const unit = clipBodyUnit(corrected, [75, 100]);
    const heads = corrected.map((f) => figureOf(f.points, [75, 100], unit).head!.r);
    expect(new Set(heads).size).toBe(1);
    const free = corrected.map((f) => figureOf(f.points, [75, 100]).head!.r);
    expect(new Set(free).size).toBeGreaterThan(1);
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
  it("회색 몸(띠)과 연한 뼈대 선을 함께 그린다", () => {
    const frames = Array.from({ length: 5 }, (_, i) => ({ t: i * 100, lm: standing(i * 0.01) }));
    const { container } = render(<SkeletonPlayer label="낙상 직전 10초" clips={[{ id: "a", label: "거실", fps: 10, frames }]} />);
    expect(container.querySelectorAll(".cn-skeleton-body path").length).toBeGreaterThan(10);
    expect(container.querySelectorAll(".cn-skeleton-bones path").length).toBeGreaterThan(3);
    expect(container.querySelector("filter")?.id).toMatch(/^cn-skeleton-melt-/);
  });
});

import { applyFallSensitivityPreset, loadConfig, type FallSensitivityPresetName } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import { FallJudge, judgeFrames, roundFeature, scoreOf, type JudgeRules, type LandmarkTuple, type PoseFrame } from "./fall-judge.js";

// 감지 앱 판정(Kotlin `FallJudge`)을 옮긴 서버 판정의 시험. 합성한 좌표(가상 값)로 같은 결과가 나오는지 봅니다.
// 시간·횟수는 설정 파일 값에서 계산합니다(테스트에 숫자를 직접 쓰지 않음, #150 결정).
const base = loadConfig();
const rulesOf = (preset: FallSensitivityPresetName): JudgeRules => applyFallSensitivityPreset(base, preset);
const normal = rulesOf("normal");

const WIDTH = 640;
const HEIGHT = 480;
const FRAME_MS = 100;
const SEEN = 0.9;

const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
const mix = (a: [number, number], b: [number, number], p: number): [number, number] => [lerp(a[0], b[0], p), lerp(a[1], b[1], p)];

/**
 * 합성 자세. `lying`이 0이면 서 있고 1이면 누워 있습니다. `sit`은 0~1로 앉은 정도입니다(서 있는 자세 대신 쓰임).
 * 관절 33개를 모두 몸 위에 둡니다(몸 상자가 좌표 전체로 정해지므로).
 */
function pose(lying: number, sit = 0, confidence = SEEN): LandmarkTuple[] {
  const standing = {
    shoulder: [0.5, 0.25] as [number, number],
    hip: [0.5, 0.5] as [number, number],
    knee: mix([0.5, 0.7], [0.62, 0.52], sit),
    ankle: mix([0.5, 0.9], [0.62, 0.9], sit),
  };
  const down = { shoulder: [0.3, 0.8] as [number, number], hip: [0.55, 0.8] as [number, number], knee: [0.75, 0.8] as [number, number], ankle: [0.9, 0.8] as [number, number] };
  const at = (k: keyof typeof standing) => mix(standing[k], down[k], lying);
  const shoulder = at("shoulder");
  const hip = at("hip");
  const knee = at("knee");
  const ankle = at("ankle");
  // 좌우는 몸이 서면 가로로, 누우면 세로로 벌립니다.
  const spread = (c: [number, number]): [[number, number], [number, number]] => {
    const dx = 0.03 * (1 - lying);
    const dy = 0.03 * lying;
    return [[c[0] - dx, c[1] - dy], [c[0] + dx, c[1] + dy]];
  };
  const lm = (xy: [number, number], seen = confidence): LandmarkTuple => [xy[0], xy[1], 0, seen];
  const out: LandmarkTuple[] = Array.from({ length: 33 }, () => lm(shoulder, 0));
  const put = (leftIndex: number, c: [number, number]) => {
    const [l, r] = spread(c);
    out[leftIndex] = lm(l);
    out[leftIndex + 1] = lm(r);
  };
  put(11, shoulder);
  put(23, hip);
  put(25, knee);
  put(27, ankle);
  return out;
}

interface Segment {
  fromMs: number;
  toMs: number;
  at: (p: number) => LandmarkTuple[];
}

/** 구간마다 `FRAME_MS` 간격으로 프레임을 만듭니다. `p`는 구간 안의 진행(0~1). */
function frames(segments: Segment[]): PoseFrame[] {
  const out: PoseFrame[] = [];
  for (const seg of segments) {
    for (let t = seg.fromMs; t < seg.toMs; t += FRAME_MS) {
      out.push({ landmarks: seg.at((t - seg.fromMs) / (seg.toMs - seg.fromMs)), imageWidth: WIDTH, imageHeight: HEIGHT, timestampMs: t });
    }
  }
  return out;
}

const sec = (s: number) => Math.round(s * 1000);
const standingFor = (fromMs: number, toMs: number): Segment => ({ fromMs, toMs, at: () => pose(0) });
/** 넘어지는 동작: 몸통 각도 급변 시간(`torso_change_window_sec`)의 절반 동안 눕습니다. */
const fallingFor = (fromMs: number, rules: JudgeRules): Segment => ({ fromMs, toMs: fromMs + Math.round(sec(rules.fall.torso_change_window_sec) / 2), at: (p) => pose(p) });
const lyingFor = (fromMs: number, toMs: number): Segment => ({ fromMs, toMs, at: () => pose(1) });

/** 서 있다가 넘어져 무동작 확인 시간보다 충분히 오래 누워 있는 영상 */
function fallClip(rules: JudgeRules): PoseFrame[] {
  const standEnd = sec(3);
  const fall = fallingFor(standEnd, rules);
  return frames([standingFor(0, standEnd), fall, lyingFor(fall.toMs, fall.toMs + sec(rules.alert.still_confirm_sec + 10))]);
}

describe("낙상 판정 (감지 앱 FallJudge를 옮긴 서버 판정)", () => {
  it("서 있다가 넘어져 가만히 누워 있으면 낙상으로 확정하고 점수와 특징값을 돌려준다", () => {
    const detection = judgeFrames(normal, fallClip(normal));
    expect(detection).not.toBeNull();
    const { features } = detection!;
    expect(features.boxRatioFlipped).toBe(true);
    expect(features.torsoAngleChangeDeg).toBeGreaterThanOrEqual(normal.fall.torso_change_deg);
    expect(features.hipDropSpeed).toBeGreaterThan(normal.fall.hip_drop_ratio / normal.fall.hip_drop_window_sec);
    expect(features.stillSec).toBeGreaterThanOrEqual(normal.alert.still_confirm_sec);
    expect(detection!.score).toBe(scoreOf(normal, features));
    expect(detection!.score).toBeGreaterThanOrEqual(normal.fall.score_threshold as number);
    // 확정은 후보 뒤 무동작 확인 시간이 지난 때입니다.
    expect(detection!.confirmedAtMs - detection!.candidateAtMs).toBeGreaterThanOrEqual(sec(normal.alert.still_confirm_sec));
  });

  it("같은 좌표를 넣으면 늘 같은 결과가 나온다", () => {
    expect(judgeFrames(normal, fallClip(normal))).toEqual(judgeFrames(normal, fallClip(normal)));
  });

  it("계속 서 있으면 낙상이 아니다", () => {
    expect(judgeFrames(normal, frames([standingFor(0, sec(60))]))).toBeNull();
  });

  it("천천히 앉았다 일어서는 일상 동작은 낙상이 아니다", () => {
    const slowSit: Segment = { fromMs: sec(3), toMs: sec(8), at: (p) => pose(0, p) };
    const sitting: Segment = { fromMs: sec(8), toMs: sec(40), at: () => pose(0, 1) };
    expect(judgeFrames(normal, frames([standingFor(0, sec(3)), slowSit, sitting]))).toBeNull();
  });

  it("넘어졌다가 곧 일어서면 확정하지 않는다(무동작 확인 전에 회복)", () => {
    const fall = fallingFor(sec(3), normal);
    const shortLie = lyingFor(fall.toMs, fall.toMs + sec(normal.alert.still_confirm_sec / 2));
    const recovered = standingFor(shortLie.toMs, shortLie.toMs + sec(normal.alert.recovery_hold_sec + 2 + normal.alert.still_confirm_sec));
    expect(judgeFrames(normal, frames([standingFor(0, sec(3)), fall, shortLie, recovered]))).toBeNull();
  });

  it("누운 뒤 계속 움직이면 무동작 시간을 세지 못해 확정하지 않는다", () => {
    const fall = fallingFor(sec(3), normal);
    const total = sec(normal.alert.still_confirm_sec + 10);
    // 누운 채 1초마다 몸 전체가 가로로 0.2(화면 가로의 20%)씩 오갑니다. 신체 길이에 견주면 무동작 기준(`lying.still_move_ratio`)을 크게 넘는 움직임입니다.
    const rolling: Segment = { fromMs: fall.toMs, toMs: fall.toMs + total, at: () => pose(1) };
    const moving = frames([rolling]).map((f, i) => ({ ...f, landmarks: f.landmarks.map(([x, y, z, c]) => [x - (Math.floor(i / 10) % 2) * 0.2, y, z, c] as LandmarkTuple) }));
    expect(judgeFrames(normal, [...frames([standingFor(0, sec(3)), fall]), ...moving])).toBeNull();
  });

  it("사람이 안 보이면(신뢰도 낮음) 낙상이 아니다", () => {
    const unseen = (fromMs: number, toMs: number): Segment => ({ fromMs, toMs, at: () => pose(1, 0, 0) });
    expect(judgeFrames(normal, frames([unseen(0, sec(60))]))).toBeNull();
  });

  it("시각이 앞 프레임보다 늦지 않은 프레임은 버린다", () => {
    const judge = new FallJudge(normal);
    const first = frames([standingFor(0, 200)]);
    first.forEach((f) => judge.onFrame(f));
    expect(judge.onFrame({ ...(first[0] as PoseFrame), timestampMs: 100 })).toBeNull();
  });

  it("민감도 묶음이 시연(sit)이면 앉은 자세를 오래 유지해도 낙상으로 확정한다(누움 조건 없음)", () => {
    const sit = rulesOf("sit");
    expect(sit.fall.require_lying).toBe(false);
    const slowSit: Segment = { fromMs: sec(3), toMs: sec(4), at: (p) => pose(0, p) };
    const sitting: Segment = { fromMs: sec(4), toMs: sec(4 + sit.alert.still_confirm_sec + 5), at: () => pose(0, 1) };
    expect(judgeFrames(sit, frames([standingFor(0, sec(3)), slowSit, sitting]))).not.toBeNull();
    // 같은 영상을 보통 묶음으로 보면 낙상이 아닙니다.
    expect(judgeFrames(normal, frames([standingFor(0, sec(3)), slowSit, sitting]))).toBeNull();
  });
});

describe("의심 점수 (감지 앱 FallScore와 같은 식)", () => {
  const { fall } = normal;
  const none = { hipDropSpeed: 0, torsoAngleChangeDeg: 0, torsoAngleChangeSec: 0, boxRatioFlipped: false, stillSec: 0 };

  it("네 특징이 모두 기준을 넘으면 가중치 합이다", () => {
    const all = { hipDropSpeed: (fall.hip_drop_ratio / fall.hip_drop_window_sec) * 2, torsoAngleChangeDeg: fall.torso_change_deg, torsoAngleChangeSec: fall.torso_change_window_sec, boxRatioFlipped: true, stillSec: fall.still_after_lying_sec + 1 };
    expect(scoreOf(normal, all)).toBe(fall.weight_hip_drop + fall.weight_torso_change + fall.weight_box_flip + fall.weight_still);
    expect(scoreOf(normal, none)).toBe(0);
  });

  it("엉덩이 하강은 기준 속도를 '넘어야', 무동작은 기준 시간을 '넘어야' 점수가 붙는다", () => {
    expect(scoreOf(normal, { ...none, hipDropSpeed: fall.hip_drop_ratio / fall.hip_drop_window_sec })).toBe(0);
    expect(scoreOf(normal, { ...none, stillSec: fall.still_after_lying_sec })).toBe(0);
    expect(scoreOf(normal, { ...none, stillSec: fall.still_after_lying_sec + 0.01 })).toBe(fall.weight_still);
  });

  it("몸통 각도는 기준 각도 이상이고 걸린 시간이 기준 안일 때만 붙는다", () => {
    expect(scoreOf(normal, { ...none, torsoAngleChangeDeg: fall.torso_change_deg, torsoAngleChangeSec: fall.torso_change_window_sec })).toBe(fall.weight_torso_change);
    expect(scoreOf(normal, { ...none, torsoAngleChangeDeg: fall.torso_change_deg, torsoAngleChangeSec: fall.torso_change_window_sec + 0.01 })).toBe(0);
  });
});

describe("특징값 반올림 (감지 앱 roundFeature와 같은 소수 둘째 자리)", () => {
  it("아주 작은 값은 NaN이 아니라 0이다(지수 표기 글자가 되는 값)", () => {
    for (const tiny of [1e-17, -1e-17, 2.5e-7, 1e-7, 0.004, -0.004]) {
      expect(roundFeature(tiny)).toBe(0);
    }
    expect(Object.is(roundFeature(-1e-17), 0)).toBe(true);
  });

  it("소수 셋째 자리는 절댓값이 커지는 쪽으로 반올림한다", () => {
    expect(roundFeature(0.005)).toBe(0.01);
    expect(roundFeature(-0.005)).toBe(-0.01);
    expect(roundFeature(1.234)).toBe(1.23);
    expect(roundFeature(1.235)).toBe(1.24);
    expect(roundFeature(0)).toBe(0);
  });

  it("몸이 거의 가만히 있는 영상(아주 작은 하강 속도)에서도 판정이 NaN 없이 끝난다", () => {
    // 서 있는 자세에서 좌표가 1e-9씩만 흔들려도 특징값이 NaN이 되어 낙상을 놓치지 않습니다.
    const jitter = frames([standingFor(0, sec(3))]).map((f, i) => ({ ...f, landmarks: f.landmarks.map(([x, y, z, c]) => [x, y + (i % 2) * 1e-9, z, c] as LandmarkTuple) }));
    const fall = fallClip(normal).filter((f) => f.timestampMs >= sec(3));
    expect(judgeFrames(normal, [...jitter, ...fall])).not.toBeNull();
  });
});

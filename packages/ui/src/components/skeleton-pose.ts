// 직전 좌표 재생(`SkeletonPlayer`)과 실시간 스켈레톤(`LiveSkeleton`)의 화면 표시용 좌표 보정과 사람 모양 계산.
// 화면에만 씁니다. 낙상 판정과 서버의 점수 재계산은 원본 좌표를 그대로 씁니다(12/14 사용자 결정, 시안 `apps/care-app/design/mock-incident.js`).
// 12/17 사용자 요청: 모든 관절을 평균 내면 넘어지는 동작(0.3~0.5초)이 무르고 늦어 보여서, 튀는 점과 발 떨림만 고칩니다.
// 12/22 #1106: 보정은 떨림만 줄이고, 관절을 받은 적 없는 자리로 옮기거나 새 관절과 어긋난 옛 자리에 두지 않습니다.

/** 관절 하나 `[x, y, 신뢰도]`. 좌표는 카메라 화면 기준 0~1. */
export type PoseJoint = readonly [number, number, number];
export type PoseFrame = { t: number; lm: ReadonlyArray<PoseJoint> };
/** 보정한 점. 믿을 만한 값이 없으면 `null`(그리지 않음). */
export type Point = readonly [number, number];
export type CorrectedFrame = { t: number; points: ReadonlyArray<Point | null> };

/** 이보다 신뢰도가 낮은 관절은 쓰지 않습니다. 감지 앱의 자세 판정 기준(`posture.min_landmark_confidence` 0.5)과 같은 값입니다. */
export const MIN_CONFIDENCE = 0.5;
/** 믿을 만한 값이 끊겨도 마지막 값을 이어 보이는 시간(ms). 이보다 길게 끊기거나 이어진 이웃 관절(`LINKED`)만 새 값을 받으면 그 부위를 그리지 않습니다. */
export const HOLD_MS = 400;
/** 튄 점으로 보는 최소 거리(화면 비율). 앞뒤 2프레임 중앙값에서 이보다 적게 벗어나면 그대로 둡니다. */
export const SPIKE_MIN = 0.05;
/** 발목·뒤꿈치·발끝이 이보다 적게 움직이면(화면 비율) 직전 자리에 둡니다. */
export const FOOT_DEADBAND = 0.012;
/** 발끝·뒤꿈치는 발목에서 종아리 길이(클립 중앙값)의 이 비율보다 멀어지지 않게 당깁니다. */
export const FOOT_MAX_RATIO = 0.4;
/**
 * 잔떨림 다듬기(One Euro 필터) 값. 거의 안 움직일 때는 `MIN_CUTOFF_HZ`로 강하게 다듬고,
 * 빠르게 움직일수록(화면 비율/초) `SPEED_GAIN`만큼 덜 다듬어 넘어지는 동작이 늦어지지 않게 합니다.
 * 12/17 예시 좌표에서 맞춘 값: 누운 뒤 잔떨림은 12/16 방식(앞뒤 0.2초 평균)보다 약 20% 적고, 넘어지는 데 걸리는 시간(어깨 높이 10~90%)은
 * 0.33초로 12/16 방식(0.4초)보다 짧습니다(원본 0.2초).
 */
export const ONE_EURO = { MIN_CUTOFF_HZ: 0.2, SPEED_GAIN: 3, SPEED_CUTOFF_HZ: 1 } as const;
/** 이어진 구간의 처음·끝에서 한쪽 필터 값만 쓰다가 앞뒤 평균으로 넘어가는 프레임 수 */
export const EDGE_FRAMES = 3;

/** 발목 27·28, 뒤꿈치 29·30, 발끝 31·32 */
const FOOT_JOINTS = new Set([27, 28, 29, 30, 31, 32]);
/** [발끝 또는 뒤꿈치, 발목, 무릎] */
const FOOT_CHAINS = [
  [31, 27, 25],
  [32, 28, 26],
  [29, 27, 25],
  [30, 28, 26],
] as const;
/** 띠로 이어진 관절 쌍: 어깨-팔꿈치-손목, 골반-무릎-발목-뒤꿈치·발끝 */
const LINKS = [
  [11, 13],
  [13, 15],
  [12, 14],
  [14, 16],
  [23, 25],
  [25, 27],
  [27, 29],
  [27, 31],
  [24, 26],
  [26, 28],
  [28, 30],
  [28, 32],
] as const;
/** 관절 번호 → 이어진 이웃 관절 번호 */
const LINKED = new Map<number, number[]>();
for (const [a, b] of LINKS) {
  LINKED.set(a, [...(LINKED.get(a) ?? []), b]);
  LINKED.set(b, [...(LINKED.get(b) ?? []), a]);
}

const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  const k = sorted.length >> 1;
  return sorted.length % 2 ? sorted[k]! : (sorted[k - 1]! + sorted[k]!) / 2;
};

type Sample = { t: number; p: Point } | null;

// `v`가 null이면 아직 속도를 잰 적이 없습니다. 둘째 값에서 잰 속도를 그대로 써서, 움직이는 중에 시작하는 구간이 0에서 출발해 늦어지지 않게 합니다.
type EuroState = { t: number; p: Point; v: Point | null };

/** One Euro 필터 한 걸음. 돌려준 상태의 `p`가 다듬은 점입니다. 앞 상태가 없거나 시각이 같으면 받은 값에서 새로 시작합니다. */
function oneEuroStep(prev: EuroState | null, sample: { t: number; p: Point }): EuroState {
  const alpha = (cutoffHz: number, dtSec: number) => 1 / (1 + 1 / (2 * Math.PI * cutoffHz * dtSec));
  const dt = Math.abs(sample.t - (prev?.t ?? sample.t)) / 1000;
  if (!prev || dt <= 0) return { t: sample.t, p: sample.p, v: null };
  const raw: Point = [(sample.p[0] - prev.p[0]) / dt, (sample.p[1] - prev.p[1]) / dt];
  const av = prev.v ? alpha(ONE_EURO.SPEED_CUTOFF_HZ, dt) : 1;
  const pv = prev.v ?? [0, 0];
  const v: Point = [pv[0] + av * (raw[0] - pv[0]), pv[1] + av * (raw[1] - pv[1])];
  const ap = alpha(ONE_EURO.MIN_CUTOFF_HZ + ONE_EURO.SPEED_GAIN * Math.hypot(v[0], v[1]), dt);
  return { t: sample.t, p: [prev.p[0] + ap * (sample.p[0] - prev.p[0]), prev.p[1] + ap * (sample.p[1] - prev.p[1])], v };
}

/** 한 방향 One Euro 필터. `null`(끊김)을 만나면 처음부터 다시 셉니다. */
function oneEuroPass(samples: ReadonlyArray<Sample>): Array<Point | null> {
  let prev: EuroState | null = null;
  return samples.map((sample) => {
    if (!sample) {
      prev = null;
      return null;
    }
    prev = oneEuroStep(prev, sample);
    return prev.p;
  });
}

/**
 * 앞으로 한 번, 뒤로 한 번 거른 값의 평균. 재생할 클립 전체가 있으므로 한쪽으로 늦어지는 것을 서로 지웁니다.
 * 이어진 구간의 처음은 앞으로 거른 값(= 받은 값), 끝은 뒤로 거른 값(= 받은 값)을 쓰고 `EDGE_FRAMES` 동안 평균으로 넘어갑니다.
 * 처음부터 반반 섞으면 넘어지는 중에 시작하는 클립의 첫 프레임이 뒤쪽 값으로 끌려 받은 좌표와 달라집니다.
 */
function oneEuroBothWays(samples: ReadonlyArray<Sample>): Array<Point | null> {
  const forward = oneEuroPass(samples);
  const backward = oneEuroPass([...samples].reverse()).reverse();
  const sinceStart = samples.map(() => 0);
  const untilEnd = samples.map(() => 0);
  samples.forEach((s, i) => (sinceStart[i] = s && i > 0 && samples[i - 1] ? sinceStart[i - 1]! + 1 : 0));
  for (let i = samples.length - 1; i >= 0; i -= 1) untilEnd[i] = samples[i] && samples[i + 1] ? untilEnd[i + 1]! + 1 : 0;
  const edge = (n: number) => Math.max(0, 1 - n / EDGE_FRAMES) / 2;
  return forward.map((a, i) => {
    const b = backward[i];
    if (!a || !b) return a;
    const w = 0.5 + edge(sinceStart[i]!) - edge(untilEnd[i]!);
    return [a[0] * w + b[0] * (1 - w), a[1] * w + b[1] * (1 - w)];
  });
}

/**
 * 받은 좌표를 화면용으로 고칩니다. 앞뒤 구간 평균은 내지 않아 빠른 움직임이 늦어지지 않습니다.
 * 1. 튄 점: 앞뒤 2프레임 중앙값에서 `SPIKE_MIN`보다 멀고, 앞뒤 움직임(속도의 1.5배)으로도 설명되지 않으면 중앙값으로 바꿉니다.
 *    넘어질 때처럼 빠르게 움직이면 앞뒤가 같은 방향으로 움직여 속도가 커지므로 그대로 남습니다.
 *    한쪽 이웃만 있는 점(클립 처음·끝, 끊김 바로 옆)은 튀었는지 알 수 없어 받은 값을 그대로 둡니다(#1106).
 * 2. 잔떨림: 관절마다 One Euro 필터(`ONE_EURO`)를 앞뒤로 한 번씩 거칩니다. 가만히 있을 때의 떨림은 가라앉고, 빠른 움직임은 거의 그대로 남습니다.
 * 3. 발 떨림: 발목·뒤꿈치·발끝은 `FOOT_DEADBAND`보다 작은 움직임을 무시하고, 발끝·뒤꿈치가 발목에서 너무 멀면 당깁니다.
 *    기준은 그 프레임이 아니라 클립 전체 종아리 길이의 중앙값(좌우 따로)입니다. 종아리가 짧게 보이는 프레임에서 발이 사라지지 않게 합니다(#1106).
 * 4. 신뢰도 낮은 점: 쓰지 않고 `HOLD_MS` 동안만 마지막 값을 이어 보입니다. 이어진 이웃 관절이 새 값을 받았으면 옛 자리와 어긋나므로
 *    잇지 않고 `null`로 두고, 새 값을 받을 때까지 다시 잇지 않습니다(#1106).
 */
export function correctFrames(frames: ReadonlyArray<PoseFrame>): CorrectedFrame[] {
  const jointCount = frames.reduce((n, f) => Math.max(n, f.lm.length), 0);
  const trusted = (f: number, j: number): PoseJoint | null => {
    const joint = frames[f]?.lm[j];
    return joint && joint[2] >= MIN_CONFIDENCE ? joint : null;
  };

  const despiked = frames.map((_, f) => {
    const row: Array<Point | null> = [];
    for (let j = 0; j < jointCount; j += 1) {
      const p = trusted(f, j);
      if (!p) {
        row.push(null);
        continue;
      }
      const prev = trusted(f - 1, j);
      const next = trusted(f + 1, j);
      if (!prev || !next) {
        // 한쪽 이웃만으로는 튄 점인지 빠른 움직임인지 가릴 수 없습니다. 늘인 자리로 바꾸면 앞 프레임의 작은 튐이 두 배로 커집니다.
        row.push([p[0], p[1]]);
        continue;
      }
      const near = [f - 2, f - 1, f + 1, f + 2].map((k) => trusted(k, j)).filter((q): q is PoseJoint => q !== null);
      const m: Point = [median(near.map((q) => q[0])), median(near.map((q) => q[1]))];
      const speed = Math.hypot(next[0] - prev[0], next[1] - prev[1]) / 2;
      const off = Math.hypot(p[0] - m[0], p[1] - m[1]);
      row.push(off > Math.max(SPIKE_MIN, speed * 1.5) ? m : [p[0], p[1]]);
    }
    return row;
  });

  const steadied: Array<Array<Point | null>> = frames.map(() => []);
  for (let j = 0; j < jointCount; j += 1) {
    const filtered = oneEuroBothWays(
      frames.map((frame, f) => {
        const p = despiked[f]![j];
        return p ? { t: frame.t, p } : null;
      }),
    );
    filtered.forEach((p, f) => (steadied[f]![j] = p));
  }

  /** 무릎 번호 → 무릎·발목이 둘 다 보인 프레임의 종아리 길이 중앙값. 그런 프레임이 없으면 없음 */
  const calfLength = new Map<number, number>();
  for (const [ankle, knee] of [[27, 25], [28, 26]] as const) {
    const lengths = steadied.flatMap((row) => {
      const a = row[ankle];
      const k = row[knee];
      return a && k ? [Math.hypot(a[0] - k[0], a[1] - k[1])] : [];
    });
    if (lengths.length > 0) calfLength.set(knee, median(lengths));
  }

  const lastSeen: Array<{ t: number; point: Point } | null> = Array.from({ length: jointCount }, () => null);
  return frames.map((frame, f) => {
    const points: Array<Point | null> = [];
    for (let j = 0; j < jointCount; j += 1) {
      let p = steadied[f]![j] ?? null;
      const held = lastSeen[j];
      const fresh = held && frame.t - held.t <= HOLD_MS ? held : null;
      if (!p) {
        if (LINKED.get(j)?.some((k) => steadied[f]![k])) lastSeen[j] = null;
        points.push(lastSeen[j] && fresh ? fresh.point : null);
        continue;
      }
      if (FOOT_JOINTS.has(j) && fresh && Math.hypot(p[0] - fresh.point[0], p[1] - fresh.point[1]) < FOOT_DEADBAND) {
        p = fresh.point;
      }
      lastSeen[j] = { t: frame.t, point: p };
      points.push(p);
    }
    for (const [tip, ankle, knee] of FOOT_CHAINS) {
      const a = points[ankle];
      const q = points[tip];
      const calf = calfLength.get(knee);
      if (!a || !q || calf === undefined) continue;
      const max = calf * FOOT_MAX_RATIO;
      const d = Math.hypot(q[0] - a[0], q[1] - a[1]);
      if (d > max && d > 0) points[tip] = [a[0] + ((q[0] - a[0]) * max) / d, a[1] + ((q[1] - a[1]) * max) / d];
    }
    return { t: frame.t, points };
  });
}

/** 실시간 보정에서 프레임이 이보다 오래(ms) 끊기면 보정 상태를 버리고 새로 시작합니다. 끊기기 전 자리에서 미끄러져 오지 않게 합니다. */
export const LIVE_RESET_MS = 1000;
/** 실시간 몸 굵기를 정할 때 보는 최근 시간(ms). 재생 클립 길이(직전 10초)와 같습니다. */
export const LIVE_UNIT_WINDOW_MS = 10_000;

export type LiveSmoother = {
  /** 새로 받은 좌표를 넣고 화면에 그릴 점을 받습니다. `t`는 받은 시각(ms)이고, 앞 프레임보다 늦지 않으면 넣지 않고 앞 결과를 돌려줍니다. */
  push(t: number, lm: ReadonlyArray<PoseJoint>): CorrectedFrame;
  /** 최근 `LIVE_UNIT_WINDOW_MS` 동안 그린 점으로 정한 몸 크기 기준값(`clipBodyUnit`과 같은 방식) */
  bodyUnit(scale: Point): number;
};

/**
 * 실시간 좌표(카메라 하나)의 화면용 보정. 다음 프레임을 모르므로 `correctFrames`처럼 앞뒤로 거르지 않고,
 * 같은 `ONE_EURO` 값으로 관절마다 앞방향만 거릅니다. 신뢰도가 `MIN_CONFIDENCE`보다 낮은 관절은 그리지 않고 그 관절만 새로 시작합니다.
 * 앞방향만 거르므로 빠르게 움직일 때 받은 좌표보다 조금 늦게 따라갑니다(재생보다 큼). 받은 좌표 자체는 바꾸지 않습니다.
 */
export function createLiveSmoother(): LiveSmoother {
  let joints: Array<EuroState | null> = [];
  let last: CorrectedFrame | null = null;
  let recent: CorrectedFrame[] = [];
  return {
    push(t, lm) {
      if (last && t <= last.t) return last;
      if (last && t - last.t > LIVE_RESET_MS) {
        joints = [];
        recent = [];
      }
      const points = lm.map((joint, j): Point | null => {
        if (joint[2] < MIN_CONFIDENCE) {
          joints[j] = null;
          return null;
        }
        const state = oneEuroStep(joints[j] ?? null, { t, p: [joint[0], joint[1]] });
        joints[j] = state;
        return state.p;
      });
      last = { t, points };
      recent = [...recent.filter((f) => t - f.t < LIVE_UNIT_WINDOW_MS), last];
      return last;
    },
    bodyUnit: (scale) => clipBodyUnit(recent, scale),
  };
}

/** MediaPipe Pose 관절 번호(contracts `POSE_LANDMARKS` 순서) 가운데 사람 모양에 쓰는 것 */
const J = {
  nose: 0,
  earL: 7,
  earR: 8,
  shoulderL: 11,
  shoulderR: 12,
  elbowL: 13,
  elbowR: 14,
  wristL: 15,
  wristR: 16,
  hipL: 23,
  hipR: 24,
  kneeL: 25,
  kneeR: 26,
  ankleL: 27,
  ankleR: 28,
  toeL: 31,
  toeR: 32,
} as const;

/**
 * 몸 부위의 굵기(반지름). 몸 크기 기준값에 곱하는 비율이라 카메라 거리가 달라도 같은 모양입니다.
 * 12/17 비교 시안 "다"의 값 그대로입니다(12/16 반영본의 약 60%, 머리는 약 80%).
 */
export const BODY = {
  head: 0.527,
  neck: 0.156,
  shoulder: 0.216,
  hip: 0.228,
  upperArm: [0.18, 0.144],
  foreArm: [0.144, 0.102],
  hand: 0.12,
  thigh: [0.264, 0.192],
  calf: [0.186, 0.114],
  foot: 0.108,
} as const;

/** 양 끝 굵기가 다른 띠 하나(팔·다리·몸통). 화면 좌표입니다. */
export type Limb = { a: Point; ra: number; b: Point; rb: number };
export type Figure = {
  head: { center: Point; r: number } | null;
  limbs: Limb[];
  /** 몸통 면(어깨 둘, 골반 둘). 넷 다 있을 때만 */
  torso: Point[] | null;
  /** 옅은 뼈대 선(꺾은선) */
  bones: Point[][];
  /** 관절 점 */
  joints: Point[];
};

const mid = (a: Point, b: Point): Point => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
const dist = (a: Point, b: Point) => Math.hypot(b[0] - a[0], b[1] - a[1]);
/** `a`→`b` 방향으로 `b`에서 `k`만큼 더 뻗은 점(손·발) */
const beyond = (a: Point, b: Point, k: number): Point => {
  const len = dist(a, b) || 1;
  return [b[0] + ((b[0] - a[0]) / len) * k, b[1] + ((b[1] - a[1]) / len) * k];
};

/**
 * 몸 크기 기준값(화면 좌표). 어깨 폭을 쓰되, 옆에서 보면 양 어깨가 겹쳐 폭이 0에 가까워지므로 몸통 길이의 0.28배보다 작아지지 않게 합니다.
 * 어깨·골반을 못 보면 0입니다.
 */
export function bodyUnitOf(points: ReadonlyArray<Point | null>, scale: Point): number {
  const at = (i: number): Point | null => {
    const p = points[i];
    return p ? [p[0] * scale[0], p[1] * scale[1]] : null;
  };
  const s = { L: at(J.shoulderL), R: at(J.shoulderR) };
  const hp = { L: at(J.hipL), R: at(J.hipR) };
  const neck = s.L && s.R ? mid(s.L, s.R) : (s.L ?? s.R);
  const pelvis = hp.L && hp.R ? mid(hp.L, hp.R) : (hp.L ?? hp.R);
  const shoulderWidth = s.L && s.R ? dist(s.L, s.R) : 0;
  const torsoLength = neck && pelvis ? dist(neck, pelvis) : 0;
  return Math.max(shoulderWidth, torsoLength * 0.28);
}

/**
 * 클립 전체에서 하나로 정한 몸 크기 기준값(프레임별 값의 중앙값). 프레임마다 재면 어깨 점의 떨림으로 몸 전체가 부풀었다 줄었다 해서
 * 재생에서는 이 값 하나를 씁니다(12/17 사용자 결정). 사람을 못 본 프레임은 빼고, 하나도 없으면 0입니다.
 */
export function clipBodyUnit(frames: ReadonlyArray<CorrectedFrame>, scale: Point): number {
  const units = frames.map((f) => bodyUnitOf(f.points, scale)).filter((u) => u > 0);
  return units.length > 0 ? median(units) : 0;
}

/**
 * 보정한 점으로 사람 모양을 만듭니다. `scale`은 0~1 좌표를 화면 좌표로 바꾸는 값입니다.
 * 얼굴·손가락 점은 떨림이 커서 쓰지 않고, 머리는 코·귀의 가운데, 손은 팔뚝 방향으로 조금 뻗은 점으로 그립니다.
 * 발은 보정한 발끝 점까지 그리고, 발끝을 못 보면 종아리 방향으로 조금 뻗은 점으로 그립니다.
 * 굵기는 추정값이라 실제 체형이 아닙니다. `fixedUnit`(0보다 크면)을 주면 이 프레임의 어깨 폭 대신 그 값으로 굵기를 정합니다(`clipBodyUnit`).
 */
export function figureOf(points: ReadonlyArray<Point | null>, scale: Point, fixedUnit = 0): Figure {
  const at = (i: number): Point | null => {
    const p = points[i];
    return p ? [p[0] * scale[0], p[1] * scale[1]] : null;
  };
  const s = { L: at(J.shoulderL), R: at(J.shoulderR) };
  const hp = { L: at(J.hipL), R: at(J.hipR) };
  const neck = s.L && s.R ? mid(s.L, s.R) : (s.L ?? s.R);
  const pelvis = hp.L && hp.R ? mid(hp.L, hp.R) : (hp.L ?? hp.R);
  const headPoints = [at(J.nose), at(J.earL), at(J.earR)].filter((p): p is Point => p !== null);
  const headCenter = headPoints.length > 0 ? ([headPoints.reduce((n, p) => n + p[0], 0) / headPoints.length, headPoints.reduce((n, p) => n + p[1], 0) / headPoints.length] as Point) : null;

  const unit = fixedUnit > 0 && (neck || pelvis) ? fixedUnit : bodyUnitOf(points, scale);
  const empty: Figure = {
    head: null,
    limbs: [],
    torso: null,
    bones: [],
    joints: [],
  };
  if (unit <= 0) {
    return empty;
  }
  const r = (ratio: number) => ratio * unit;
  const limbs: Limb[] = [];
  const add = (a: Point | null, ra: number, b: Point | null, rb: number) => {
    if (a && b) limbs.push({ a, ra, b, rb });
  };
  const bones: Point[][] = [];
  const chain = (...ps: Array<Point | null>) => {
    const line = ps.filter((p): p is Point => p !== null);
    if (line.length > 1) bones.push(line);
  };

  if (headCenter && neck) add(headCenter, r(BODY.neck), neck, r(BODY.neck));
  add(s.L, r(BODY.shoulder), s.R, r(BODY.shoulder));
  add(hp.L, r(BODY.hip), hp.R, r(BODY.hip));
  add(s.L, r(BODY.shoulder), hp.L, r(BODY.hip) * 0.9);
  add(s.R, r(BODY.shoulder), hp.R, r(BODY.hip) * 0.9);
  const joints: Point[] = [];
  for (const side of ["L", "R"] as const) {
    const shoulder = s[side];
    const elbow = at(side === "L" ? J.elbowL : J.elbowR);
    const wrist = at(side === "L" ? J.wristL : J.wristR);
    const hip = hp[side];
    const knee = at(side === "L" ? J.kneeL : J.kneeR);
    const ankle = at(side === "L" ? J.ankleL : J.ankleR);
    const toe = at(side === "L" ? J.toeL : J.toeR);
    add(shoulder, r(BODY.upperArm[0]), elbow, r(BODY.upperArm[1]));
    add(elbow, r(BODY.foreArm[0]), wrist, r(BODY.foreArm[1]));
    if (elbow && wrist) add(wrist, r(BODY.hand), beyond(elbow, wrist, r(0.3)), r(BODY.hand) * 0.8);
    add(hip, r(BODY.thigh[0]), knee, r(BODY.thigh[1]));
    add(knee, r(BODY.calf[0]), ankle, r(BODY.calf[1]));
    const foot = ankle ? (toe ?? (knee ? beyond(knee, ankle, r(0.5)) : null)) : null;
    add(ankle, r(BODY.foot), foot, r(BODY.foot) * 0.8);
    chain(shoulder, elbow, wrist);
    chain(hip, knee, ankle, toe);
    for (const p of [elbow, wrist, knee, ankle]) if (p) joints.push(p);
  }
  chain(headCenter, neck, pelvis);
  chain(s.L, s.R);
  chain(hp.L, hp.R);
  if (headCenter) joints.push(headCenter);
  for (const p of [s.L, s.R, hp.L, hp.R]) if (p) joints.push(p);

  return {
    head: headCenter ? { center: headCenter, r: r(BODY.head) } : null,
    limbs,
    torso: s.L && s.R && hp.L && hp.R ? [s.L, hp.L, hp.R, s.R] : null,
    bones,
    joints,
  };
}

const fixed = (n: number) => n.toFixed(2);
/** 꺾은선·다각형 경로 */
export const pathOf = (points: ReadonlyArray<Point>, close = true) => `${points.map(([x, y], i) => `${i ? "L" : "M"}${fixed(x)} ${fixed(y)}`).join("")}${close ? "Z" : ""}`;
/** 띠의 몸(사다리꼴). 양 끝 원은 따로 그립니다. */
export function limbPath({ a, ra, b, rb }: Limb): string {
  const len = dist(a, b) || 1;
  const nx = -(b[1] - a[1]) / len;
  const ny = (b[0] - a[0]) / len;
  return pathOf([
    [a[0] + nx * ra, a[1] + ny * ra],
    [b[0] + nx * rb, b[1] + ny * rb],
    [b[0] - nx * rb, b[1] - ny * rb],
    [a[0] - nx * ra, a[1] - ny * ra],
  ]);
}

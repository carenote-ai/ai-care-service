// 직전 좌표 재생(`SkeletonPlayer`)의 화면 표시용 좌표 다듬기와 사람 모양 계산.
// 화면에만 씁니다. 낙상 판정과 서버의 점수 재계산은 원본 좌표를 그대로 씁니다(12/14 사용자 결정, 시안 `apps/care-app/design/mock-incident.js`).

/** 관절 하나 `[x, y, 신뢰도]`. 좌표는 카메라 화면 기준 0~1. */
export type PoseJoint = readonly [number, number, number];
export type PoseFrame = { t: number; lm: ReadonlyArray<PoseJoint> };
/** 다듬은 점. 믿을 만한 값이 없으면 `null`(그리지 않음). */
export type Point = readonly [number, number];
export type SmoothedFrame = { t: number; points: ReadonlyArray<Point | null> };

/** 이보다 신뢰도가 낮은 관절은 다듬기에 넣지 않습니다. 감지 앱의 자세 판정 기준(`posture.min_landmark_confidence` 0.5)과 같은 값입니다. */
export const MIN_CONFIDENCE = 0.5;
/** 앞뒤로 함께 평균 내는 시간(ms). 5fps면 앞뒤 1프레임, 15fps면 앞뒤 3프레임입니다. */
export const SMOOTH_HALF_WINDOW_MS = 200;
/** 믿을 만한 값이 끊겨도 마지막 값을 이어 보이는 시간(ms). 이보다 길게 끊기면 그 부위를 그리지 않습니다. */
export const HOLD_MS = 600;

/**
 * 관절마다 앞뒤 `SMOOTH_HALF_WINDOW_MS` 안의 믿을 만한 값을 신뢰도로 가중 평균합니다.
 * 발끝처럼 프레임마다 튀는 점이 가라앉고, 잠깐 가려진 관절은 `HOLD_MS` 동안 마지막 값을 이어 보입니다.
 */
export function smoothFrames(frames: ReadonlyArray<PoseFrame>): SmoothedFrame[] {
  const jointCount = frames.reduce((n, f) => Math.max(n, f.lm.length), 0);
  const lastSeen: Array<{ t: number; point: Point } | null> = Array.from({ length: jointCount }, () => null);
  return frames.map((frame, index) => {
    const points: Array<Point | null> = [];
    for (let j = 0; j < jointCount; j += 1) {
      let sx = 0;
      let sy = 0;
      let sw = 0;
      for (let k = index; k >= 0 && frame.t - frames[k]!.t <= SMOOTH_HALF_WINDOW_MS; k -= 1) {
        const joint = frames[k]!.lm[j];
        if (joint && joint[2] >= MIN_CONFIDENCE) {
          sx += joint[0] * joint[2];
          sy += joint[1] * joint[2];
          sw += joint[2];
        }
      }
      for (let k = index + 1; k < frames.length && frames[k]!.t - frame.t <= SMOOTH_HALF_WINDOW_MS; k += 1) {
        const joint = frames[k]!.lm[j];
        if (joint && joint[2] >= MIN_CONFIDENCE) {
          sx += joint[0] * joint[2];
          sy += joint[1] * joint[2];
          sw += joint[2];
        }
      }
      if (sw > 0) {
        const point: Point = [sx / sw, sy / sw];
        lastSeen[j] = { t: frame.t, point };
        points.push(point);
      } else {
        const held = lastSeen[j];
        points.push(held && frame.t - held.t <= HOLD_MS ? held.point : null);
      }
    }
    return { t: frame.t, points };
  });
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
} as const;

/**
 * 몸 부위의 굵기(반지름). 몸 크기 기준값에 곱하는 비율이라 카메라 거리가 달라도 같은 모양입니다.
 * 시안(`mock-incident.js`의 `BODY`)에서 눈으로 맞춘 값을 그대로 씁니다.
 */
export const BODY = {
  head: 0.66,
  neck: 0.26,
  shoulder: 0.4,
  hip: 0.42,
  upperArm: [0.3, 0.25],
  foreArm: [0.24, 0.18],
  hand: 0.22,
  thigh: [0.46, 0.34],
  calf: [0.32, 0.2],
  foot: 0.2,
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
 * 다듬은 점으로 사람 모양을 만듭니다. `scale`은 0~1 좌표를 화면 좌표로 바꾸는 값입니다.
 * 얼굴·손가락·발끝 점은 떨림이 커서 쓰지 않고, 머리는 코·귀의 가운데, 손·발은 팔뚝·종아리 방향으로 조금 뻗은 점으로 그립니다.
 * 굵기는 추정값이라 실제 체형이 아닙니다.
 */
export function figureOf(points: ReadonlyArray<Point | null>, scale: Point): Figure {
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

  // 몸 크기 기준값. 어깨 폭을 쓰되, 옆에서 보면 양 어깨가 겹쳐 폭이 0에 가까워지므로 몸통 길이의 0.28배보다 작아지지 않게 합니다.
  const shoulderWidth = s.L && s.R ? dist(s.L, s.R) : 0;
  const torsoLength = neck && pelvis ? dist(neck, pelvis) : 0;
  const unit = Math.max(shoulderWidth, torsoLength * 0.28);
  const empty: Figure = { head: null, limbs: [], torso: null, bones: [], joints: [] };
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
    add(shoulder, r(BODY.upperArm[0]), elbow, r(BODY.upperArm[1]));
    add(elbow, r(BODY.foreArm[0]), wrist, r(BODY.foreArm[1]));
    if (elbow && wrist) add(wrist, r(BODY.hand), beyond(elbow, wrist, r(0.3)), r(BODY.hand) * 0.8);
    add(hip, r(BODY.thigh[0]), knee, r(BODY.thigh[1]));
    add(knee, r(BODY.calf[0]), ankle, r(BODY.calf[1]));
    if (knee && ankle) add(ankle, r(BODY.foot), beyond(knee, ankle, r(0.5)), r(BODY.foot) * 0.9);
    chain(shoulder, elbow, wrist);
    chain(hip, knee, ankle);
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
export const pathOf = (points: ReadonlyArray<Point>, close = true) =>
  `${points.map(([x, y], i) => `${i ? "L" : "M"}${fixed(x)} ${fixed(y)}`).join("")}${close ? "Z" : ""}`;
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

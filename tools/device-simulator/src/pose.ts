import { POSE_LANDMARKS, type Landmarks } from "@ai-care/contracts";

// 가상 관절 좌표(MediaPipe Pose 33개 순서, 화면 크기를 1로 본 비율). 사람이 찍힌 것이 아니라 시연용 모양입니다.
// 관절 이름과 순서는 `packages/contracts`의 `POSE_LANDMARKS`를 그대로 씁니다(순서를 여기서 새로 정하지 않음).

export type Point = readonly [number, number];

/** 몸의 중심선에 놓인 관절 위치와 좌우로 벌어지는 방향(`side`). 왼쪽은 중심 + side/2, 오른쪽은 중심 − side/2. */
export interface Skeleton {
  head: Point;
  shoulder: Point;
  elbow: Point;
  wrist: Point;
  hip: Point;
  knee: Point;
  ankle: Point;
  /** 발끝이 발목에서 앞쪽으로 나간 만큼 */
  foot: Point;
  side: Point;
}

export type PoseKind = "STANDING" | "SITTING" | "LYING";

const POSES: Record<PoseKind, Skeleton> = {
  STANDING: {
    head: [0.5, 0.17],
    shoulder: [0.5, 0.3],
    elbow: [0.5, 0.43],
    wrist: [0.5, 0.55],
    hip: [0.5, 0.55],
    knee: [0.5, 0.75],
    ankle: [0.5, 0.92],
    foot: [0.03, 0.03],
    side: [0.12, 0],
  },
  SITTING: {
    head: [0.5, 0.3],
    shoulder: [0.5, 0.43],
    elbow: [0.5, 0.55],
    wrist: [0.55, 0.66],
    hip: [0.5, 0.66],
    knee: [0.65, 0.64],
    ankle: [0.65, 0.88],
    foot: [0.04, 0.02],
    side: [0.12, 0],
  },
  // 바닥 기준선(시드의 `floor_line_y` 0.8) 근처에 옆으로 누운 모양
  LYING: {
    head: [0.2, 0.79],
    shoulder: [0.3, 0.79],
    elbow: [0.38, 0.79],
    wrist: [0.47, 0.79],
    hip: [0.5, 0.79],
    knee: [0.65, 0.79],
    ankle: [0.8, 0.79],
    foot: [0.04, 0],
    side: [0, 0.1],
  },
};

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const round = (value: number) => Math.round(value * 10000) / 10000;
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const lerpPoint = (a: Point, b: Point, t: number): Point => [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];

/** 두 모양 사이를 `t`(0~1)만큼 섞습니다. */
export function blendSkeleton(from: Skeleton, to: Skeleton, t: number): Skeleton {
  return {
    head: lerpPoint(from.head, to.head, t),
    shoulder: lerpPoint(from.shoulder, to.shoulder, t),
    elbow: lerpPoint(from.elbow, to.elbow, t),
    wrist: lerpPoint(from.wrist, to.wrist, t),
    hip: lerpPoint(from.hip, to.hip, t),
    knee: lerpPoint(from.knee, to.knee, t),
    ankle: lerpPoint(from.ankle, to.ankle, t),
    foot: lerpPoint(from.foot, to.foot, t),
    side: lerpPoint(from.side, to.side, t),
  };
}

export function skeletonOf(kind: PoseKind): Skeleton {
  return POSES[kind];
}

/** 신뢰도. 모든 관절이 또렷하게 보이는 것으로 둡니다. */
const CONFIDENCE = 0.95;

export interface LandmarkOptions {
  /**
   * 숨쉬기: 어깨와 머리만 이 값(화면 비율)만큼 위아래로 흔듭니다. 엉덩이는 움직이지 않으므로
   * 서버의 "최근 30초 이동량"(엉덩이 중심 기준)에는 잡히지 않습니다. 기본 0.
   */
  breath?: number;
}

/** 모양(`Skeleton`) 하나에서 관절 33개를 정해진 순서로 만듭니다. */
export function toLandmarks(skeleton: Skeleton, options: LandmarkOptions = {}): Landmarks {
  const breath = options.breath ?? 0;
  const at = (center: Point, sideScale: number, sign: 1 | -1, extra: Point = [0, 0]): Point => [
    center[0] + (skeleton.side[0] * sideScale * sign) / 2 + extra[0],
    center[1] + (skeleton.side[1] * sideScale * sign) / 2 + extra[1],
  ];
  const lift: Point = [0, breath];
  // 머리에서 어깨로 향하는 방향(몸의 아래쪽). 얼굴 관절을 이 방향과 좌우로 조금씩 벌려 놓습니다.
  const axisX = skeleton.shoulder[0] - skeleton.head[0];
  const axisY = skeleton.shoulder[1] - skeleton.head[1];
  const axisLength = Math.hypot(axisX, axisY) || 1;
  const axis: Point = [axisX / axisLength, axisY / axisLength];
  const face = (side: 1 | -1 | 0, sideScale: number, along: number): Point => [
    skeleton.head[0] + (skeleton.side[0] * sideScale * side) / 2 + axis[0] * along + lift[0],
    skeleton.head[1] + (skeleton.side[1] * sideScale * side) / 2 + axis[1] * along + lift[1],
  ];
  const hand = (wrist: Point, offset: Point): Point => [wrist[0] + offset[0], wrist[1] + offset[1]];
  const foot = (ankle: Point, scale: number): Point => [ankle[0] + skeleton.foot[0] * scale, ankle[1] + skeleton.foot[1] * scale];

  const leftWrist = at(skeleton.wrist, 1.4, 1);
  const rightWrist = at(skeleton.wrist, 1.4, -1);
  const leftAnkle = at(skeleton.ankle, 0.7, 1);
  const rightAnkle = at(skeleton.ankle, 0.7, -1);

  const points: Record<(typeof POSE_LANDMARKS)[number], Point> = {
    NOSE: face(0, 0, 0),
    LEFT_EYE_INNER: face(1, 0.1, -0.01),
    LEFT_EYE: face(1, 0.2, -0.01),
    LEFT_EYE_OUTER: face(1, 0.3, -0.01),
    RIGHT_EYE_INNER: face(-1, 0.1, -0.01),
    RIGHT_EYE: face(-1, 0.2, -0.01),
    RIGHT_EYE_OUTER: face(-1, 0.3, -0.01),
    LEFT_EAR: face(1, 0.5, 0.005),
    RIGHT_EAR: face(-1, 0.5, 0.005),
    MOUTH_LEFT: face(1, 0.12, 0.02),
    MOUTH_RIGHT: face(-1, 0.12, 0.02),
    LEFT_SHOULDER: at(skeleton.shoulder, 1, 1, lift),
    RIGHT_SHOULDER: at(skeleton.shoulder, 1, -1, lift),
    LEFT_ELBOW: at(skeleton.elbow, 1.3, 1),
    RIGHT_ELBOW: at(skeleton.elbow, 1.3, -1),
    LEFT_WRIST: leftWrist,
    RIGHT_WRIST: rightWrist,
    LEFT_PINKY: hand(leftWrist, [0.005, 0.01]),
    RIGHT_PINKY: hand(rightWrist, [-0.005, 0.01]),
    LEFT_INDEX: hand(leftWrist, [0.01, 0.015]),
    RIGHT_INDEX: hand(rightWrist, [-0.01, 0.015]),
    LEFT_THUMB: hand(leftWrist, [0.01, 0.005]),
    RIGHT_THUMB: hand(rightWrist, [-0.01, 0.005]),
    LEFT_HIP: at(skeleton.hip, 0.7, 1),
    RIGHT_HIP: at(skeleton.hip, 0.7, -1),
    LEFT_KNEE: at(skeleton.knee, 0.7, 1),
    RIGHT_KNEE: at(skeleton.knee, 0.7, -1),
    LEFT_ANKLE: leftAnkle,
    RIGHT_ANKLE: rightAnkle,
    LEFT_HEEL: hand(leftAnkle, [-0.01, 0.01]),
    RIGHT_HEEL: hand(rightAnkle, [-0.01, 0.01]),
    LEFT_FOOT_INDEX: foot(leftAnkle, 1),
    RIGHT_FOOT_INDEX: foot(rightAnkle, 1),
  };

  return POSE_LANDMARKS.map((name): [number, number, number] => {
    const [x, y] = points[name];
    return [round(clamp(x)), round(clamp(y)), CONFIDENCE];
  });
}

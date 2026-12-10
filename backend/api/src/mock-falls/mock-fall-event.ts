import { randomUUID } from "node:crypto";
import { DeviceEvent, FallDetectedEvent, LANDMARK_MODEL, POSE_LANDMARKS, SKELETON_SCHEMA_VERSION, type ClipFrame, type Landmarks, type SkeletonClip } from "@ai-care/contracts";
import type { z } from "zod";

// 관리자 모의 낙상(명세 02 F-ADM-05 2번, 부록 B 292번)이 서버 안에서 만드는 낙상 감지 이벤트.
// 의심 점수·특징값·직전 10초 좌표는 이벤트 시뮬레이터의 낙상 이벤트(`tools/device-simulator/src/events.ts`의 `buildFallEvent`,
// `lying` 각본이 처음 보내는 것)와 같은 값입니다. api는 시뮬레이터 패키지에 의존하지 않으므로(도구가 서버를 부르는 방향뿐) 같은 규칙을 여기에 두고,
// 같은 시각·이벤트 ID로 만든 두 이벤트가 같은지 `mock-fall-event.test.ts`가 시뮬레이터 파일을 직접 불러 확인합니다. 시뮬레이터를 고치면 그 시험이 알려 줍니다.
// 그래서 서버 최종 확인(F-DET-03 3번)을 통과하고(`OK`), 점수가 `fall.high_score_threshold` 이상이며, 보낸 시각과 확정 시각이 같아 늦게 도착한 기록도 아닙니다.

type FallEvent = z.infer<typeof FallDetectedEvent>;

/**
 * 이벤트의 설정 버전. 설정 버전 보관(#95)이 들어오기 전에는 서버가 어떤 값이든 지금 설정으로 계산합니다(`currentFallConfigResolver`).
 * #95가 들어오면 이 값을 서버의 지금 설정 버전으로 바꿔야 합니다. 아니면 서버 최종 확인이 `CONFIG_VERSION_UNKNOWN`으로 어긋납니다.
 */
export const MOCK_FALL_CONFIG_VERSION = "server-mock-fall";

// ── 좌표 (시뮬레이터 `pose.ts`의 서 있음·누움과 같은 값) ──

type Point = readonly [number, number];

interface Skeleton {
  head: Point;
  shoulder: Point;
  elbow: Point;
  wrist: Point;
  hip: Point;
  knee: Point;
  ankle: Point;
  foot: Point;
  side: Point;
}

const STANDING: Skeleton = {
  head: [0.5, 0.17],
  shoulder: [0.5, 0.3],
  elbow: [0.5, 0.43],
  wrist: [0.5, 0.55],
  hip: [0.5, 0.55],
  knee: [0.5, 0.75],
  ankle: [0.5, 0.92],
  foot: [0.03, 0.03],
  side: [0.12, 0],
};

/** 바닥 기준선(시드의 `floor_line_y` 0.8) 근처에 옆으로 누운 모양 */
const LYING: Skeleton = {
  head: [0.2, 0.79],
  shoulder: [0.3, 0.79],
  elbow: [0.38, 0.79],
  wrist: [0.47, 0.79],
  hip: [0.5, 0.79],
  knee: [0.65, 0.79],
  ankle: [0.8, 0.79],
  foot: [0.04, 0],
  side: [0, 0.1],
};

const CONFIDENCE = 0.95;
const clamp = (value: number) => Math.min(1, Math.max(0, value));
const round = (value: number) => Math.round(value * 10000) / 10000;
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const lerpPoint = (a: Point, b: Point, t: number): Point => [lerp(a[0], b[0], t), lerp(a[1], b[1], t)];

function blend(from: Skeleton, to: Skeleton, t: number): Skeleton {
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

/** 모양 하나에서 관절 33개를 `POSE_LANDMARKS` 순서로 만듭니다. */
function toLandmarks(skeleton: Skeleton): Landmarks {
  const at = (center: Point, sideScale: number, sign: 1 | -1): Point => [
    center[0] + (skeleton.side[0] * sideScale * sign) / 2,
    center[1] + (skeleton.side[1] * sideScale * sign) / 2,
  ];
  const axisX = skeleton.shoulder[0] - skeleton.head[0];
  const axisY = skeleton.shoulder[1] - skeleton.head[1];
  const axisLength = Math.hypot(axisX, axisY) || 1;
  const axis: Point = [axisX / axisLength, axisY / axisLength];
  const face = (side: 1 | -1 | 0, sideScale: number, along: number): Point => [
    skeleton.head[0] + (skeleton.side[0] * sideScale * side) / 2 + axis[0] * along,
    skeleton.head[1] + (skeleton.side[1] * sideScale * side) / 2 + axis[1] * along,
  ];
  const offset = (base: Point, by: Point): Point => [base[0] + by[0], base[1] + by[1]];
  const foot = (ankle: Point): Point => [ankle[0] + skeleton.foot[0], ankle[1] + skeleton.foot[1]];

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
    LEFT_SHOULDER: at(skeleton.shoulder, 1, 1),
    RIGHT_SHOULDER: at(skeleton.shoulder, 1, -1),
    LEFT_ELBOW: at(skeleton.elbow, 1.3, 1),
    RIGHT_ELBOW: at(skeleton.elbow, 1.3, -1),
    LEFT_WRIST: leftWrist,
    RIGHT_WRIST: rightWrist,
    LEFT_PINKY: offset(leftWrist, [0.005, 0.01]),
    RIGHT_PINKY: offset(rightWrist, [-0.005, 0.01]),
    LEFT_INDEX: offset(leftWrist, [0.01, 0.015]),
    RIGHT_INDEX: offset(rightWrist, [-0.01, 0.015]),
    LEFT_THUMB: offset(leftWrist, [0.01, 0.005]),
    RIGHT_THUMB: offset(rightWrist, [-0.01, 0.005]),
    LEFT_HIP: at(skeleton.hip, 0.7, 1),
    RIGHT_HIP: at(skeleton.hip, 0.7, -1),
    LEFT_KNEE: at(skeleton.knee, 0.7, 1),
    RIGHT_KNEE: at(skeleton.knee, 0.7, -1),
    LEFT_ANKLE: leftAnkle,
    RIGHT_ANKLE: rightAnkle,
    LEFT_HEEL: offset(leftAnkle, [-0.01, 0.01]),
    RIGHT_HEEL: offset(rightAnkle, [-0.01, 0.01]),
    LEFT_FOOT_INDEX: foot(leftAnkle),
    RIGHT_FOOT_INDEX: foot(rightAnkle),
  };

  return POSE_LANDMARKS.map((name): [number, number, number] => {
    const [x, y] = points[name];
    return [round(clamp(x)), round(clamp(y)), CONFIDENCE];
  });
}

// ── 이벤트 ──

/** 좌표 클립: 10초, 초당 10프레임. 5초까지 서 있다가 0.5초 만에 쓰러져 끝까지 누워 있습니다. */
const CLIP_SECONDS = 10;
const CLIP_FPS = 10;
const FALL_START_FRAME = 50;
const FALL_FRAMES = 5;

function buildClip(startAt: Date): SkeletonClip {
  const frames: ClipFrame[] = [];
  for (let i = 0; i < CLIP_SECONDS * CLIP_FPS; i += 1) {
    const fallen = i - FALL_START_FRAME;
    const progress = Math.min(1, Math.max(0, fallen / FALL_FRAMES));
    const posture = fallen < 0 ? "STANDING" : fallen < FALL_FRAMES ? "UNKNOWN" : "LYING";
    frames.push({ t: i * (1000 / CLIP_FPS), posture, lm: toLandmarks(blend(STANDING, LYING, progress)) });
  }
  return { fps: CLIP_FPS, startAt: startAt.toISOString(), frames, schemaVersion: SKELETON_SCHEMA_VERSION, landmarkModel: LANDMARK_MODEL };
}

/**
 * 모의 낙상 이벤트. 이벤트 ID는 새 UUID, 감지·확정·보낸 시각은 서버 시각(`now`)입니다.
 * 점수 82는 시뮬레이터와 같은 네 가중치의 합이고, 특징값도 시뮬레이터와 같습니다. 만든 값은 계약(`DeviceEvent`)으로 한 번 더 검사합니다.
 */
export function buildMockFallEvent(context: { now: Date; eventId?: string; configVersion?: string }): FallEvent {
  const { now } = context;
  const event = {
    eventId: context.eventId ?? randomUUID(),
    type: "FALL_DETECTED",
    occurredAt: now.toISOString(),
    sentAt: now.toISOString(),
    configVersion: context.configVersion ?? MOCK_FALL_CONFIG_VERSION,
    payload: {
      confirmedAt: now.toISOString(),
      score: 82,
      features: {
        hipDropSpeed: 1.2,
        torsoAngleChangeDeg: 85,
        torsoAngleChangeSec: 0.6,
        boxRatioFlipped: true,
        stillSec: 35,
        isSleepHours: false,
      },
      clip: buildClip(new Date(now.getTime() - CLIP_SECONDS * 1000)),
    },
  };
  return FallDetectedEvent.parse(DeviceEvent.parse(event));
}

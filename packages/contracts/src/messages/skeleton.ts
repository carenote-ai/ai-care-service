// 좌표 프레임 형식의 단일 정의 (규약 8, 명세 6장 3-1). 감지 앱(Kotlin)은 여기서 내보낸 JSON Schema를 씁니다.
import { z } from "zod";
import { Posture } from "../enums/index.js";
import { DateTime } from "../common.js";

/**
 * MediaPipe Pose 33개 관절의 순서. `lm[i]`가 이 배열의 `i`번째 관절입니다.
 * 순서를 바꾸면 이전 좌표를 읽을 수 없으므로 바꾸지 않습니다. 모델을 바꾸면 `landmarkModel`을 바꿉니다.
 */
export const POSE_LANDMARKS = [
  "NOSE",
  "LEFT_EYE_INNER",
  "LEFT_EYE",
  "LEFT_EYE_OUTER",
  "RIGHT_EYE_INNER",
  "RIGHT_EYE",
  "RIGHT_EYE_OUTER",
  "LEFT_EAR",
  "RIGHT_EAR",
  "MOUTH_LEFT",
  "MOUTH_RIGHT",
  "LEFT_SHOULDER",
  "RIGHT_SHOULDER",
  "LEFT_ELBOW",
  "RIGHT_ELBOW",
  "LEFT_WRIST",
  "RIGHT_WRIST",
  "LEFT_PINKY",
  "RIGHT_PINKY",
  "LEFT_INDEX",
  "RIGHT_INDEX",
  "LEFT_THUMB",
  "RIGHT_THUMB",
  "LEFT_HIP",
  "RIGHT_HIP",
  "LEFT_KNEE",
  "RIGHT_KNEE",
  "LEFT_ANKLE",
  "RIGHT_ANKLE",
  "LEFT_HEEL",
  "RIGHT_HEEL",
  "LEFT_FOOT_INDEX",
  "RIGHT_FOOT_INDEX",
] as const;

export const LANDMARK_COUNT = POSE_LANDMARKS.length; // 33

/** 좌표 형식 버전과 관절 모델 (G-25). `incident_clips.schema_version`·`landmark_model`에 저장합니다. */
export const SKELETON_SCHEMA_VERSION = 1;
export const LANDMARK_MODEL = "mediapipe-pose-33";

const unit = z.number().min(0).max(1);

/** 관절 하나 `[x, y, 신뢰도]`. 좌표와 신뢰도는 0~1. */
export const Landmark = z.tuple([unit, unit, unit]);
export type Landmark = z.infer<typeof Landmark>;

/** 한 프레임의 관절 33개. 정해진 순서(`POSE_LANDMARKS`)로 담습니다. */
export const Landmarks = z.array(Landmark).length(LANDMARK_COUNT);
export type Landmarks = z.infer<typeof Landmarks>;

/** 직전 10초 좌표의 프레임. `t`는 `startAt`에서 지난 밀리초. */
export const ClipFrame = z.looseObject({
  t: z.number().int().nonnegative(),
  posture: Posture,
  lm: Landmarks,
});
export type ClipFrame = z.infer<typeof ClipFrame>;

/** 낙상·누움 이벤트의 판정 직전 10초 좌표. */
export const SkeletonClip = z.looseObject({
  fps: z.number().positive(),
  startAt: DateTime,
  frames: z.array(ClipFrame),
  /** 없으면 1로 읽습니다(옛 형식). */
  schemaVersion: z.number().int().positive().optional(),
  /** 없으면 `mediapipe-pose-33`으로 읽습니다(옛 형식). */
  landmarkModel: z.string().optional(),
});
export type SkeletonClip = z.infer<typeof SkeletonClip>;

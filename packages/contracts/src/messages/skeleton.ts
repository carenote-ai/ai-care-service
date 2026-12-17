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

/**
 * 사건 클립의 지금 형식 버전과 관절 모델 (G-25, 명세 6장 3-1, 부록 B 348번). `incident_clips.schema_version`·`landmark_model`에 저장합니다.
 * 2부터 관절이 `[x, y, z, 신뢰도]`(`ClipLandmark`)입니다.
 */
export const SKELETON_SCHEMA_VERSION = 2;
/** z가 없는 형식 `[x, y, 신뢰도]`(`Landmark`)의 버전. 버전을 보내지 않은 옛 클립과 서버·시뮬레이터가 만드는 모의 낙상 클립이 이 버전입니다. */
export const SKELETON_SCHEMA_VERSION_WITHOUT_Z = 1;
export const LANDMARK_MODEL = "mediapipe-pose-33";

const unit = z.number().min(0).max(1);

/** 관절 하나 `[x, y, 신뢰도]`. 좌표와 신뢰도는 0~1. 실시간 좌표(`SKELETON_FRAME`)와 버전 1 클립에 씁니다. */
export const Landmark = z.tuple([unit, unit, unit]);
export type Landmark = z.infer<typeof Landmark>;

/** 한 프레임의 관절 33개. 정해진 순서(`POSE_LANDMARKS`)로 담습니다. */
export const Landmarks = z.array(Landmark).length(LANDMARK_COUNT);
export type Landmarks = z.infer<typeof Landmarks>;

/** 버전 2 클립의 관절 하나 `[x, y, z, 신뢰도]`. z는 MediaPipe 값 그대로라 0~1 범위가 아니고 음수일 수 있습니다. */
export const ClipLandmark = z.tuple([unit, unit, z.number(), unit]);
export type ClipLandmark = z.infer<typeof ClipLandmark>;

/** 버전 2 클립의 한 프레임 관절 33개. 순서는 `Landmarks`와 같습니다. */
export const ClipLandmarks = z.array(ClipLandmark).length(LANDMARK_COUNT);
export type ClipLandmarks = z.infer<typeof ClipLandmarks>;

/** 직전 10초 좌표의 프레임. `t`는 `startAt`에서 지난 밀리초. `lm`의 모양은 클립의 `schemaVersion`이 정합니다(`SkeletonClip`이 검사). */
export const ClipFrame = z.looseObject({
  t: z.number().int().nonnegative(),
  posture: Posture,
  lm: z.union([Landmarks, ClipLandmarks]),
});
export type ClipFrame = z.infer<typeof ClipFrame>;

/** 이 형식 버전의 클립 관절에 z가 있는지. 버전이 없으면 1로 읽습니다. */
export function hasClipZ(schemaVersion: number | undefined): boolean {
  return (schemaVersion ?? SKELETON_SCHEMA_VERSION_WITHOUT_Z) > SKELETON_SCHEMA_VERSION_WITHOUT_Z;
}

/**
 * 관절 값의 개수가 `schemaVersion`과 맞는지 봅니다. 어긋난 채 저장하면 읽는 쪽이 z를 신뢰도로 읽습니다.
 * 내보낸 JSON Schema에는 이 검사가 나타나지 않습니다.
 */
export function checkClipLandmarkSize(clip: { schemaVersion?: number | undefined; frames: ClipFrame[] }, ctx: z.RefinementCtx): void {
  const size = hasClipZ(clip.schemaVersion) ? 4 : 3;
  const index = clip.frames.findIndex((frame) => frame.lm[0]?.length !== size);
  if (index >= 0) {
    ctx.addIssue({ code: "custom", path: ["frames", index, "lm"], message: `schemaVersion ${clip.schemaVersion ?? "없음"}의 관절은 값이 ${size}개여야 합니다.` });
  }
}

const skeletonClipShape = {
  fps: z.number().positive(),
  startAt: DateTime,
  frames: z.array(ClipFrame),
  /** 없으면 1로 읽습니다(옛 형식). */
  schemaVersion: z.number().int().positive().optional(),
  /** 없으면 `mediapipe-pose-33`으로 읽습니다(옛 형식). */
  landmarkModel: z.string().optional(),
};

/** 낙상·누움 이벤트의 판정 직전 10초 좌표. 버전이 없거나 1이면 관절이 `[x, y, 신뢰도]`, 2부터 `[x, y, z, 신뢰도]`입니다. */
export const SkeletonClip = z.looseObject(skeletonClipShape).superRefine(checkClipLandmarkSize);
export type SkeletonClip = z.infer<typeof SkeletonClip>;

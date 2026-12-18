import type { TestAnalysisFrame } from "@ai-care/contracts";
import { LANDMARK_COUNT, TEST_ANALYSIS_MAX_FRAMES } from "@ai-care/contracts";

// 검증용 영상 분석(F-DET-09, 이슈 #195)의 좌표 추출. 브라우저가 영상에서 MediaPipe Pose로 관절 좌표만 뽑고,
// 원본 영상은 서버로 보내지 않습니다(`[제안]`). 영상 파일은 `URL.createObjectURL`로만 읽고 어디에도 올리지 않습니다.

/** 한 프레임의 사람 하나: 관절 33개 `[x, y, z, 신뢰도]`. 사람이 없으면 null. */
export type DetectedPose = readonly (readonly [number, number, number, number])[] | null;

/** `videoTimeMs` 시점에 보이는 영상 프레임에서 자세를 뽑는 함수. MediaPipe 구현은 `createMediaPipeDetector`, 시험은 가짜를 넣습니다. */
export type PoseDetect = (video: HTMLVideoElement, videoTimeMs: number) => DetectedPose;

export interface ExtractOptions {
  /** 초당 몇 프레임을 뽑을지. 감지 앱의 `device.inference_fps` 설정값을 씁니다(숫자는 설정에서만). */
  sampleFps: number;
  onProgress?: (done: number, total: number) => void;
  signal?: AbortSignal;
}

export interface Extracted {
  imageWidth: number;
  imageHeight: number;
  frames: TestAnalysisFrame[];
  /** 사람을 찾지 못해 건너뛴 프레임 수 */
  skippedFrames: number;
}

export class ExtractionError extends Error {
  constructor(
    readonly code: "TOO_MANY_FRAMES" | "NO_VIDEO_SIZE" | "NO_PERSON" | "ABORTED" | "VIDEO_ERROR",
    message: string,
  ) {
    super(message);
  }
}

const unit = (v: number): number => Math.min(1, Math.max(0, v));

/** 서버 계약(`ClipLandmark`): x·y·신뢰도는 0~1로 자르고 z는 그대로 둡니다. */
export function toClipLandmarks(pose: NonNullable<DetectedPose>): TestAnalysisFrame["lm"] {
  return pose.map(([x, y, z, c]) => [unit(x), unit(y), z, unit(c)] as [number, number, number, number]);
}

/** 영상 시간을 `timeSec`로 옮기고 그 프레임이 준비될 때까지 기다립니다. */
function seek(video: HTMLVideoElement, timeSec: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = () => {
      video.removeEventListener("seeked", done);
      video.removeEventListener("error", failed);
      resolve();
    };
    const failed = () => {
      video.removeEventListener("seeked", done);
      video.removeEventListener("error", failed);
      reject(new ExtractionError("VIDEO_ERROR", "영상을 읽지 못했습니다."));
    };
    video.addEventListener("seeked", done);
    video.addEventListener("error", failed);
    video.currentTime = timeSec;
  });
}

/** 뽑게 될 프레임 수. 상한(`TEST_ANALYSIS_MAX_FRAMES`)을 넘으면 시작 전에 알리려고 따로 둡니다. */
export function plannedFrames(durationSec: number, sampleFps: number): number {
  return Math.max(1, Math.floor(durationSec * sampleFps));
}

/** 영상을 `sampleFps` 간격으로 돌며 좌표를 뽑습니다. 프레임의 `t`는 영상 시작에서 지난 밀리초입니다. */
export async function extractFrames(video: HTMLVideoElement, detect: PoseDetect, { sampleFps, onProgress, signal }: ExtractOptions): Promise<Extracted> {
  const imageWidth = video.videoWidth;
  const imageHeight = video.videoHeight;
  if (!(imageWidth > 0 && imageHeight > 0)) {
    throw new ExtractionError("NO_VIDEO_SIZE", "영상 크기를 알 수 없습니다.");
  }
  const total = plannedFrames(video.duration, sampleFps);
  if (total > TEST_ANALYSIS_MAX_FRAMES) {
    throw new ExtractionError("TOO_MANY_FRAMES", `영상이 너무 깁니다. 한 번에 ${TEST_ANALYSIS_MAX_FRAMES}프레임까지 분석할 수 있습니다.`);
  }
  const frames: TestAnalysisFrame[] = [];
  let skipped = 0;
  let lastT = -1;
  for (let i = 0; i < total; i += 1) {
    if (signal?.aborted) {
      throw new ExtractionError("ABORTED", "분석을 멈췄습니다.");
    }
    const timeSec = i / sampleFps;
    await seek(video, timeSec);
    const t = Math.round(timeSec * 1000);
    const pose = detect(video, t);
    // 서버는 t가 앞 프레임보다 커야 받습니다.
    if (pose && pose.length === LANDMARK_COUNT && t > lastT) {
      frames.push({ t, lm: toClipLandmarks(pose) });
      lastT = t;
    } else {
      skipped += 1;
    }
    onProgress?.(i + 1, total);
  }
  if (frames.length === 0) {
    throw new ExtractionError("NO_PERSON", "영상에서 사람을 찾지 못했습니다.");
  }
  return { imageWidth, imageHeight, frames, skippedFrames: skipped };
}

/** 영상 파일을 열어 좌표를 뽑습니다. 파일은 이 브라우저 안에서만 읽고 어디에도 올리지 않으며, 끝나면 임시 주소를 지웁니다. */
export async function extractFromFile(file: File, detect: PoseDetect, options: ExtractOptions): Promise<Extracted> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.muted = true;
  video.preload = "auto";
  try {
    await new Promise<void>((resolve, reject) => {
      video.addEventListener("loadeddata", () => resolve(), { once: true });
      video.addEventListener("error", () => reject(new ExtractionError("VIDEO_ERROR", "영상을 읽지 못했습니다. 브라우저가 열 수 있는 형식인지 확인해 주세요.")), { once: true });
      video.src = url;
    });
    return await extractFrames(video, detect, options);
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

// MediaPipe 실행 파일(wasm)과 자세 모델. 빌드 묶음에 넣고 같은 출처에서 받습니다(외부 주소에서 받지 않음).
// wasm은 vite 설정이 `node_modules`에서 `/mediapipe/wasm`으로 내줍니다. 모델 파일은 저장소에 두지 않으며 `apps/admin-web/public/mediapipe/`에 사람이 받아 둡니다(README).
export const POSE_WASM_BASE = "/mediapipe/wasm";
export const POSE_MODEL_URL = "/mediapipe/pose_landmarker_full.task";

/** MediaPipe Pose Landmarker(영상 모드)로 자세를 뽑는 함수를 만듭니다. 처음 부를 때 wasm과 모델을 받습니다. */
export async function createMediaPipeDetector(): Promise<{ detect: PoseDetect; close: () => void }> {
  const { FilesetResolver, PoseLandmarker } = await import("@mediapipe/tasks-vision");
  const fileset = await FilesetResolver.forVisionTasks(POSE_WASM_BASE);
  const landmarker = await PoseLandmarker.createFromOptions(fileset, { baseOptions: { modelAssetPath: POSE_MODEL_URL }, runningMode: "VIDEO", numPoses: 1 });
  return {
    detect: (video, videoTimeMs) => {
      const person = landmarker.detectForVideo(video, videoTimeMs).landmarks[0];
      return person ? person.map((p) => [p.x, p.y, p.z, p.visibility ?? 0] as const) : null;
    },
    close: () => landmarker.close(),
  };
}

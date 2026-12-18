import { randomUUID } from "node:crypto";
import { DeviceEvent, LANDMARK_MODEL, SKELETON_SCHEMA_VERSION, type ActivityBucket, type ClipFrame, type LyingRule, type SkeletonClip } from "@ai-care/contracts";
import { DEFAULT_CONFIG_VERSION, SIMULATOR_APP_VERSION } from "./defaults.js";
import { blendSkeleton, skeletonOf, toClipLandmarks } from "./pose.js";

// 감지 앱이 서버로 보내는 이벤트(`POST /devices/{deviceId}/events`)를 만듭니다. 형식은 `packages/contracts`의 `DeviceEvent`이고,
// 만든 값은 그 스키마로 한 번 더 검사합니다. 테스트 표시는 넣지 않습니다: 서버가 기기의 "데모 모드 허용"으로 붙입니다(부록 B 252번).

export type FallDetectedEvent = Extract<DeviceEvent, { type: "FALL_DETECTED" }>;
export type HeartbeatEvent = Extract<DeviceEvent, { type: "HEARTBEAT" }>;
export type LyingDetectedEvent = Extract<DeviceEvent, { type: "LYING_DETECTED" }>;
export type ActivityBatchEvent = Extract<DeviceEvent, { type: "ACTIVITY_BATCH" }>;

export interface EventContext {
  /** 이벤트에 찍는 시각(기기 시계). 보낸 시각(`sentAt`)도 같은 값이라 늦게 도착한 기록이 아닙니다. */
  now: Date;
  configVersion?: string;
  eventId?: string;
}

/**
 * 좌표 클립: 10초, 초당 15프레임, 관절마다 `[x, y, z, 신뢰도]`(형식 버전 2). 5초까지 서 있다가 약 0.5초 만에 쓰러져 끝까지 누워 있습니다.
 * 15fps는 섀도 판정(`ml-shadow`)이 받는 최소 빈도입니다. 더 낮으면 `LOW_FPS`로 건너뜁니다(명세 07장 `skip_reason`).
 */
const CLIP_SECONDS = 10;
const CLIP_FPS = 15;
const FALL_START_FRAME = 75;
const FALL_FRAMES = 8;
/** 프레임 시각(`t`, 밀리초 정수). 15fps는 66.67ms 간격이라 반올림합니다. */
const frameTime = (i: number) => Math.round((i * 1000) / CLIP_FPS);

export function buildFallClip(startAt: Date): SkeletonClip {
  const standing = skeletonOf("STANDING");
  const lying = skeletonOf("LYING");
  const frames: ClipFrame[] = [];
  for (let i = 0; i < CLIP_SECONDS * CLIP_FPS; i += 1) {
    const fallen = i - FALL_START_FRAME;
    const progress = Math.min(1, Math.max(0, fallen / FALL_FRAMES));
    const posture = fallen < 0 ? "STANDING" : fallen < FALL_FRAMES ? "UNKNOWN" : "LYING";
    frames.push({ t: frameTime(i), posture, lm: toClipLandmarks(blendSkeleton(standing, lying, progress)) });
  }
  return {
    fps: CLIP_FPS,
    startAt: startAt.toISOString(),
    frames,
    schemaVersion: SKELETON_SCHEMA_VERSION,
    landmarkModel: LANDMARK_MODEL,
  };
}

/**
 * 낙상 감지 이벤트. 특징값은 `config/detection.yaml`의 `fall.*` 기준을 넘는 값으로 정했고(엉덩이 하강, 몸통 각도 급변, 박스 비율 전환,
 * 누운 뒤 움직임 적음), 점수 82는 네 가중치의 합(30+25+12+15)입니다. 서버가 같은 식으로 다시 계산해 `OK`가 되는지는
 * `backend/api/src/seed/simulator-compat.test.ts`가 실제 설정 파일로 확인합니다.
 */
export function buildFallEvent(context: EventContext): FallDetectedEvent {
  const { now } = context;
  const event = {
    eventId: context.eventId ?? randomUUID(),
    type: "FALL_DETECTED",
    occurredAt: now.toISOString(),
    sentAt: now.toISOString(),
    configVersion: context.configVersion ?? DEFAULT_CONFIG_VERSION,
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
      clip: buildFallClip(new Date(now.getTime() - CLIP_SECONDS * 1000)),
    },
  };
  return DeviceEvent.parse(event) as FallDetectedEvent;
}

/**
 * 누움 기준마다 싣는 "움직임 없이 누워 있던 시간"(초). `config/detection.yaml`의 `lying.*` 운영 기준과 같게 두었고,
 * 어긋나면 `backend/api/src/seed/simulator-compat.test.ts`가 실패합니다.
 */
export const LYING_STILL_SEC: Record<LyingRule, number> = {
  FLOOR: 5 * 60,
  NON_BEDROOM: 10 * 60,
  DAYTIME: 30 * 60,
  SLEEP_BEDROOM: 120 * 60,
  AFTER_RECOVERY: 5 * 60,
};

/** 직전 10초 좌표: 처음부터 끝까지 누워 있습니다. */
function buildLyingClip(startAt: Date): SkeletonClip {
  const lm = toClipLandmarks(skeletonOf("LYING"));
  const frames: ClipFrame[] = Array.from({ length: CLIP_SECONDS * CLIP_FPS }, (_, i) => ({ t: frameTime(i), posture: "LYING", lm }));
  return { fps: CLIP_FPS, startAt: startAt.toISOString(), frames, schemaVersion: SKELETON_SCHEMA_VERSION, landmarkModel: LANDMARK_MODEL };
}

/** 장시간 누움 감지 이벤트. 서버는 이 이벤트의 처리(#174)가 들어오기 전까지 503으로 답합니다. */
export function buildLyingEvent(context: EventContext & { rule: LyingRule }): LyingDetectedEvent {
  const { now, rule } = context;
  const stillSec = LYING_STILL_SEC[rule];
  const event = {
    eventId: context.eventId ?? randomUUID(),
    type: "LYING_DETECTED",
    occurredAt: now.toISOString(),
    sentAt: now.toISOString(),
    configVersion: context.configVersion ?? DEFAULT_CONFIG_VERSION,
    payload: {
      rule,
      lyingSince: new Date(now.getTime() - stillSec * 1000).toISOString(),
      stillSec,
      clip: buildLyingClip(new Date(now.getTime() - CLIP_SECONDS * 1000)),
    },
  };
  return DeviceEvent.parse(event) as LyingDetectedEvent;
}

export type HeartbeatStatus = "normal" | "low-battery" | "high-temp";

/** 상태마다 바꾸는 값. 서버 경고 기준(`device.low_battery_pct`·`high_temp_c`)을 넘는 값이며 호환 시험이 확인합니다. */
const HEARTBEAT_VALUES: Record<HeartbeatStatus, { batteryPct: number; isCharging: boolean; temperatureC: number }> = {
  normal: { batteryPct: 80, isCharging: true, temperatureC: 31 },
  "low-battery": { batteryPct: 10, isCharging: false, temperatureC: 31 },
  "high-temp": { batteryPct: 80, isCharging: true, temperatureC: 50 },
};

/** heartbeat. 기본은 정상(배터리 충분, 충전 중)이고 `status`로 배터리·온도 경고 값을 싣습니다. 카메라 정상, 어둡지 않음. */
export function buildHeartbeatEvent(context: EventContext & { isWsConnected: boolean; status?: HeartbeatStatus | undefined }): HeartbeatEvent {
  const { now } = context;
  const event = {
    eventId: context.eventId ?? randomUUID(),
    type: "HEARTBEAT",
    occurredAt: now.toISOString(),
    sentAt: now.toISOString(),
    configVersion: context.configVersion ?? DEFAULT_CONFIG_VERSION,
    payload: {
      ...HEARTBEAT_VALUES[context.status ?? "normal"],
      appVersion: SIMULATOR_APP_VERSION,
      actualFps: 14.8,
      isCameraOk: true,
      isWsConnected: context.isWsConnected,
      lastMotionAt: new Date(now.getTime() - 5000).toISOString(),
      isTooDark: false,
      deviceTime: now.toISOString(),
      pendingEventCount: 0,
    },
  };
  return DeviceEvent.parse(event) as HeartbeatEvent;
}

/** 활동 요약 1시간 묶음(명세 03 F-DET-06). 1분 단위 60칸만 싣고 관절 좌표·영상은 싣지 않습니다. 취소된 낙상 후보는 0으로 둡니다. */
export function buildActivityBatchEvent(context: EventContext & { hourStart: Date; buckets: readonly ActivityBucket[] }): ActivityBatchEvent {
  const { now } = context;
  const event = {
    eventId: context.eventId ?? randomUUID(),
    type: "ACTIVITY_BATCH",
    occurredAt: now.toISOString(),
    sentAt: now.toISOString(),
    configVersion: context.configVersion ?? DEFAULT_CONFIG_VERSION,
    payload: {
      hourStart: context.hourStart.toISOString(),
      buckets: context.buckets.map((bucket) => ({ ...bucket })),
      cancelledFallCandidates: 0,
    },
  };
  return DeviceEvent.parse(event) as ActivityBatchEvent;
}

import { randomUUID } from "node:crypto";
import { DeviceEvent, LANDMARK_MODEL, SKELETON_SCHEMA_VERSION, type ActivityBucket, type ClipFrame, type SkeletonClip } from "@ai-care/contracts";
import { DEFAULT_CONFIG_VERSION, SIMULATOR_APP_VERSION } from "./defaults.js";
import { blendSkeleton, skeletonOf, toLandmarks } from "./pose.js";

// 감지 앱이 서버로 보내는 이벤트(`POST /devices/{deviceId}/events`)를 만듭니다. 형식은 `packages/contracts`의 `DeviceEvent`이고,
// 만든 값은 그 스키마로 한 번 더 검사합니다. 테스트 표시는 넣지 않습니다: 서버가 기기의 "데모 모드 허용"으로 붙입니다(부록 B 252번).

export type FallDetectedEvent = Extract<DeviceEvent, { type: "FALL_DETECTED" }>;
export type HeartbeatEvent = Extract<DeviceEvent, { type: "HEARTBEAT" }>;
export type ActivityBatchEvent = Extract<DeviceEvent, { type: "ACTIVITY_BATCH" }>;

export interface EventContext {
  /** 이벤트에 찍는 시각(기기 시계). 보낸 시각(`sentAt`)도 같은 값이라 늦게 도착한 기록이 아닙니다. */
  now: Date;
  configVersion?: string;
  eventId?: string;
}

/** 좌표 클립: 10초, 초당 10프레임. 5초까지 서 있다가 0.5초 만에 쓰러져 끝까지 누워 있습니다. */
const CLIP_SECONDS = 10;
const CLIP_FPS = 10;
const FALL_START_FRAME = 50;
const FALL_FRAMES = 5;

export function buildFallClip(startAt: Date): SkeletonClip {
  const standing = skeletonOf("STANDING");
  const lying = skeletonOf("LYING");
  const frames: ClipFrame[] = [];
  for (let i = 0; i < CLIP_SECONDS * CLIP_FPS; i += 1) {
    const fallen = i - FALL_START_FRAME;
    const progress = Math.min(1, Math.max(0, fallen / FALL_FRAMES));
    const posture = fallen < 0 ? "STANDING" : fallen < FALL_FRAMES ? "UNKNOWN" : "LYING";
    frames.push({ t: i * (1000 / CLIP_FPS), posture, lm: toLandmarks(blendSkeleton(standing, lying, progress)) });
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

/** 정상 heartbeat: 배터리 충분, 충전 중, 카메라 정상, WebSocket 연결됨, 어둡지 않음. */
export function buildHeartbeatEvent(context: EventContext & { isWsConnected: boolean }): HeartbeatEvent {
  const { now } = context;
  const event = {
    eventId: context.eventId ?? randomUUID(),
    type: "HEARTBEAT",
    occurredAt: now.toISOString(),
    sentAt: now.toISOString(),
    configVersion: context.configVersion ?? DEFAULT_CONFIG_VERSION,
    payload: {
      batteryPct: 80,
      isCharging: true,
      temperatureC: 31,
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

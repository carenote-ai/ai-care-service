// 감지 앱 → 서버 이벤트 `POST /api/v1/devices/{deviceId}/events` (규약 8, 명세 6장 3-1).
// 테스트 여부는 요청에 싣지 않고 서버가 정합니다(부록 B 252번).
// `HELP_REQUESTED`는 없앴습니다. 도움 요청은 대상자 폰의 `POST /help-requests`입니다(회의1202 확인 7).
import { z } from "zod";
import { LyingRule } from "../enums/index.js";
import { DateTime, Uuid } from "../common.js";
import { SkeletonClip } from "./skeleton.js";

export const DeviceEventType = z.enum(["FALL_DETECTED", "LYING_DETECTED", "HEARTBEAT", "ACTIVITY_BATCH", "SHADOW_FALL_RECORD"]);
export type DeviceEventType = z.infer<typeof DeviceEventType>;

/** 낙상 특징값 `features` (명세 6장 8-3). */
export const FallFeatures = z.looseObject({
  /** 엉덩이 중심 하강 속도 (신체 길이/초). */
  hipDropSpeed: z.number(),
  torsoAngleChangeDeg: z.number(),
  torsoAngleChangeSec: z.number(),
  boxRatioFlipped: z.boolean(),
  /** 누운 뒤 움직임이 적었던 시간(초). */
  stillSec: z.number(),
  /** 평소 취침 시간대인지. */
  isSleepHours: z.boolean().optional(),
});
export type FallFeatures = z.infer<typeof FallFeatures>;

/**
 * 감지 앱의 섀도 낙상 모델 결과 (명세 F-DET-02, 부록 B 319번).
 * 기록용입니다. 경보, 의심 점수(`score`), 119, 서버 재계산에 쓰지 않습니다.
 */
export const ShadowModelResult = z.looseObject({
  /** 모델 파일 SHA-256의 앞 12자. 앱에 모델이 없으면 `null`. */
  version: z.string().min(1).max(64).nullable(),
  /** 모델이 낸 낙상 점수 0~1. 점수를 못 냈으면 `null`. */
  score: z.number().min(0).max(1).nullable(),
});
export type ShadowModelResult = z.infer<typeof ShadowModelResult>;

export const FallDetectedPayload = z.looseObject({
  /** 감지 폰이 낙상을 확정한 자기 시각. 서버는 `sentAt`과의 차이로 늦음을 셉니다. */
  confirmedAt: DateTime,
  score: z.number().min(0).max(100),
  features: FallFeatures,
  clip: SkeletonClip,
  /** 형식이 어긋나면 이 필드만 버립니다. 기록용 값 때문에 낙상 이벤트를 거부하지 않습니다. */
  shadowModel: ShadowModelResult.optional().catch(undefined),
});
export type FallDetectedPayload = z.infer<typeof FallDetectedPayload>;

export const LyingDetectedPayload = z.looseObject({
  rule: LyingRule,
  lyingSince: DateTime,
  stillSec: z.number().nonnegative(),
  /** 판정 직전 10초 좌표 (회의1202 확인 9). */
  clip: SkeletonClip,
});
export type LyingDetectedPayload = z.infer<typeof LyingDetectedPayload>;

export const HeartbeatPayload = z.looseObject({
  batteryPct: z.number().min(0).max(100),
  isCharging: z.boolean(),
  temperatureC: z.number().nullable(),
  appVersion: z.string(),
  actualFps: z.number().nonnegative(),
  isCameraOk: z.boolean(),
  isWsConnected: z.boolean(),
  lastMotionAt: DateTime.nullable(),
  isTooDark: z.boolean(),
  /** 감지 폰의 자기 시각. 서버 시각과의 차이를 셉니다. */
  deviceTime: DateTime,
  /** 아직 보내지 못한 기록 수 (회의1202 45번). */
  pendingEventCount: z.number().int().nonnegative(),
  /** FCM 토큰이 바뀐 때만 싣습니다(부록 B 134번). 로그에 남기지 않습니다. */
  fcmToken: z.string().optional(),
});
export type HeartbeatPayload = z.infer<typeof HeartbeatPayload>;

export const ActivityBucket = z.looseObject({
  standingSec: z.number().nonnegative(),
  sittingSec: z.number().nonnegative(),
  lyingSec: z.number().nonnegative(),
  absentSec: z.number().nonnegative(),
  activityIndex: z.number().nonnegative(),
});
export type ActivityBucket = z.infer<typeof ActivityBucket>;

export const ActivityBatchPayload = z.looseObject({
  hourStart: DateTime,
  /** 1분 단위 60개. */
  buckets: z.array(ActivityBucket).length(60),
  cancelledFallCandidates: z.number().int().nonnegative(),
});
export type ActivityBatchPayload = z.infer<typeof ActivityBatchPayload>;

/**
 * 규칙이 낙상 후보를 내지 않았는데 섀도 모델 점수가 기준을 넘었을 때 보내는 기록 전용 메시지의 `payload`
 * (명세 F-DET-02, 6장 3-1, 부록 B 320번. 12/13 사용자 결정, `[제안]`, 보안 확인 전).
 * 사건을 만들지 않고 경보·119·체인·서버 재계산에 쓰지 않습니다.
 * 점수, 시각, 모델 버전만 싣습니다. 좌표 클립·특징값·의심 점수 같은 정하지 않은 키는 파싱할 때 버립니다(저장하지 않음).
 */
export const ShadowFallRecordPayload = z.object({
  /** 모델 점수가 기준을 넘은 때의 감지 폰 시각. 서버는 `sentAt`과의 차이로 늦음을 셉니다. */
  exceededAt: DateTime,
  shadowModel: z.object({
    /** 모델 파일 SHA-256의 앞 12자. 점수를 낸 모델이 있어야 보내므로 `null`이 없습니다. */
    version: z.string().min(1).max(64),
    /** 모델이 낸 낙상 점수 0~1. 기준값 이상일 때만 보냅니다(기준값은 설정에 둠, 명세). */
    score: z.number().min(0).max(1),
  }),
});
export type ShadowFallRecordPayload = z.infer<typeof ShadowFallRecordPayload>;

/** 모든 감지 이벤트의 공통 봉투 (명세 6장 3-1, 회의1202 34번). */
const envelope = {
  eventId: Uuid,
  occurredAt: DateTime,
  /** 감지 폰이 보낸 때의 자기 시각. */
  sentAt: DateTime,
  configVersion: z.string(),
};

export const FallDetectedEvent = z.looseObject({ ...envelope, type: z.literal("FALL_DETECTED"), payload: FallDetectedPayload });
export const LyingDetectedEvent = z.looseObject({ ...envelope, type: z.literal("LYING_DETECTED"), payload: LyingDetectedPayload });
export const HeartbeatEvent = z.looseObject({ ...envelope, type: z.literal("HEARTBEAT"), payload: HeartbeatPayload });
export const ActivityBatchEvent = z.looseObject({ ...envelope, type: z.literal("ACTIVITY_BATCH"), payload: ActivityBatchPayload });
export const ShadowFallRecordEvent = z.looseObject({ ...envelope, type: z.literal("SHADOW_FALL_RECORD"), payload: ShadowFallRecordPayload });

export const DeviceEvent = z.discriminatedUnion("type", [FallDetectedEvent, LyingDetectedEvent, HeartbeatEvent, ActivityBatchEvent, ShadowFallRecordEvent]);
export type DeviceEvent = z.infer<typeof DeviceEvent>;

/** 기기 토큰·대상자 폰 토큰으로 부른 응답의 `meta` (회의1202 48번). */
export const DeviceResponseMeta = z.looseObject({
  serverTime: DateTime,
  traceId: z.string().optional(),
});
export type DeviceResponseMeta = z.infer<typeof DeviceResponseMeta>;

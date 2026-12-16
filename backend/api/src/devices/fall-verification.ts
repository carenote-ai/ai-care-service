import type { FallDetectedEvent, FallFeatures, SkeletonClip } from "@ai-care/contracts";
import type { DetectionConfig } from "@ai-care/shared";
import type { z } from "zod";

// 낙상 이벤트의 서버 최종 확인 (명세 03 F-DET-03 "서버 최종 확인의 세부", 이슈 #100 할 일 1~3번).
// `P0` 범위는 특징값 재계산과 좌표 정합성 검사까지입니다. 좌표 기반 재판정은 `P1`(부록 B 67번)이라 넣지 않습니다. 이 방식은 보안 확인 12/9(#308 S5)로 지금 값대로 정해졌고, 기기 서명은 `P1` 이후입니다.
// 정합성 기준은 출발값입니다(G-113).

export type FallConfig = DetectionConfig["fall"];

/** 이벤트에 실린 설정 버전의 `fall.*` 값. 보관에 없는 버전이면 null. */
export type FallConfigResolver = (configVersion: string) => FallConfig | null;

/**
 * 메모리에 없으면 DB 보관(`detection_config_versions`)에서 찾는 판정 값 찾기(03 F-DET-03 4번, 부록 B 327번, #673).
 * 지금·직전 버전은 바로 돌려주고, 그 밖의 버전만 DB를 읽습니다.
 */
export type AsyncFallConfigResolver = (configVersion: string) => FallConfig | null | Promise<FallConfig | null>;

/**
 * 어떤 버전이든 지금 설정 파일의 값으로 계산합니다. 시험 전용입니다.
 * 서버는 `activateDetectionConfig`(device-config.ts, #95·#673)의 함수를 씁니다(지금·직전 버전, 없으면 DB 보관의 어느 버전이든. 보관에 없는 버전은 null).
 */
export function currentFallConfigResolver(config: Pick<DetectionConfig, "fall">): FallConfigResolver {
  return () => config.fall;
}

/**
 * 네 특징값에 03 F-DET-02 표의 가중치를 더합니다. 시간대 맥락 가점은 특징값에 없으므로,
 * 기기가 보낸 `score`가 이 합보다 정확히 `fall.time_context_weight`만큼 클 때만 더합니다.
 */
export function recomputeFallScore(features: FallFeatures, reportedScore: number, fall: FallConfig): number {
  let sum = 0;
  // 엉덩이 중심 하강: 구간(`hip_drop_window_sec`) 안에 신체 길이의 `hip_drop_ratio`만큼 내려간 속도를 '넘으면'
  if (features.hipDropSpeed > fall.hip_drop_ratio / fall.hip_drop_window_sec) {
    sum += fall.weight_hip_drop;
  }
  // 몸통 각도 급변: `torso_change_deg` 이상 바뀌었고 걸린 시간이 `torso_change_window_sec` 안
  if (features.torsoAngleChangeDeg >= fall.torso_change_deg && features.torsoAngleChangeSec <= fall.torso_change_window_sec) {
    sum += fall.weight_torso_change;
  }
  if (features.boxRatioFlipped) {
    sum += fall.weight_box_flip;
  }
  // 누운 뒤 움직임 적음: `still_after_lying_sec` '초과'
  if (features.stillSec > fall.still_after_lying_sec) {
    sum += fall.weight_still;
  }
  return reportedScore - sum === fall.time_context_weight ? sum + fall.time_context_weight : sum;
}

export type ClipIssue = "FRAME_COUNT" | "TIME_ORDER" | "CLIP_TOO_LONG" | "LAST_POSTURE_STANDING";

/** 좌표 정합성: 프레임 수, `t` 순서, 마지막 `t`, 마지막 자세. 문제가 없으면 빈 배열. */
export function checkClip(clip: SkeletonClip, fall: FallConfig): ClipIssue[] {
  const issues: ClipIssue[] = [];
  const { frames } = clip;
  // 클립은 넘어진 때 앞 `clip_before_sec` + 뒤 `clip_after_sec`(#785). 뒤는 확정이 빠르면 짧고, 옛 감지 앱은 뒤를 담지 않으므로
  // 프레임 수는 앞 길이의 절반만 요구하고, 길이 상한은 앞 + 뒤로 봅니다.
  const clipSec = fall.clip_before_sec + fall.clip_after_sec;
  if (frames.length < (clip.fps * fall.clip_before_sec) / 2) {
    issues.push("FRAME_COUNT");
  }
  if (frames.some((frame, i) => i > 0 && frame.t <= (frames[i - 1] as { t: number }).t)) {
    issues.push("TIME_ORDER");
  }
  const last = frames.at(-1);
  if (last && last.t > (clipSec + 1) * 1000) {
    issues.push("CLIP_TOO_LONG");
  }
  if (last?.posture === "STANDING") {
    issues.push("LAST_POSTURE_STANDING");
  }
  return issues;
}

/**
 * `MISMATCH`의 사유. `CONFIG_STALE`은 다른 사유로 이미 `MISMATCH`인 기록의 설정 버전이 서버 현재 버전과 다를 때 더합니다
 * (보안 확인 12/9 #308 S8 덧붙임, 부록 B 337번, #406). 그것만으로 `MISMATCH`가 되지 않고, 보류 동작도 바꾸지 않습니다.
 */
export type MismatchReason = "SCORE_BELOW_THRESHOLD" | "CLIP_INCONSISTENT" | "CONFIG_VERSION_UNKNOWN" | "CONFIG_STALE";

export interface FallVerification {
  verification: "OK" | "MISMATCH";
  reasons: MismatchReason[];
  clipIssues: ClipIssue[];
  /** 보관에 없는 버전이면 계산하지 못해 null */
  recomputedScore: number | null;
  /** 보관에 없는 설정 버전 → 기기 경고 `CONFIG_STALE` */
  isConfigStale: boolean;
}

/**
 * 이벤트에 실린 설정 버전의 값으로 점수를 다시 계산하고 좌표를 검사합니다. 어긋나도 거부하지 않고 `MISMATCH`로 표시합니다.
 * "버전이 다르면 검증 생략"은 쓰지 않습니다(F-DET-03 4번).
 * `currentConfigVersion`(서버 현재 설정 버전)을 주면, `MISMATCH`이고 기록의 버전이 그와 다를 때 사유 `CONFIG_STALE`을 더합니다.
 * 옛 버전 값으로 계산해 `OK`가 된 기록은 표시하지 않습니다(#406 범위 밖).
 */
export function verifyFallEvent(event: z.infer<typeof FallDetectedEvent>, resolve: FallConfigResolver, currentConfigVersion?: string | null): FallVerification {
  const isStale = currentConfigVersion !== undefined && currentConfigVersion !== null && event.configVersion !== currentConfigVersion;
  const fall = resolve(event.configVersion);
  if (fall === null) {
    const reasons: MismatchReason[] = isStale ? ["CONFIG_VERSION_UNKNOWN", "CONFIG_STALE"] : ["CONFIG_VERSION_UNKNOWN"];
    return { verification: "MISMATCH", reasons, clipIssues: [], recomputedScore: null, isConfigStale: true };
  }
  const reasons: MismatchReason[] = [];
  const recomputedScore = recomputeFallScore(event.payload.features, event.payload.score, fall);
  if (recomputedScore < fall.score_threshold) {
    reasons.push("SCORE_BELOW_THRESHOLD");
  }
  const clipIssues = checkClip(event.payload.clip, fall);
  if (clipIssues.length > 0) {
    reasons.push("CLIP_INCONSISTENT");
  }
  if (reasons.length > 0 && isStale) {
    reasons.push("CONFIG_STALE");
  }
  return { verification: reasons.length === 0 ? "OK" : "MISMATCH", reasons, clipIssues, recomputedScore, isConfigStale: false };
}

/**
 * 발생한 지 이보다 오래된 낙상 기록은 409 `EVENT_TOO_OLD`로 받지 않습니다(03 F-DET-03 표, 팀장 결정 12/3, 회의1202 27번. 보안 확인 전).
 * 명세가 정한 규칙이고 설정 키가 없어 상수로 둡니다(PR 본문 "확인이 필요한 점").
 */
export const EVENT_TOO_OLD_SEC = 24 * 60 * 60;

export interface Lateness {
  kind: "ON_TIME" | "LATE" | "TOO_OLD";
  /** 보낸 때 − 확정한 때(초). 같은 기기 시계끼리의 차이라 기기 시계가 틀려도 맞습니다. 음수는 0으로 봅니다. */
  lateBySec: number;
}

/** 늦음은 `sentAt − payload.confirmedAt`으로 셉니다(06장 3-1, 07장 `late_by_sec`). */
export function classifyLateness(sentAt: string, confirmedAt: string, staleMessageMin: number): Lateness {
  const lateBySec = Math.max(0, Math.round((Date.parse(sentAt) - Date.parse(confirmedAt)) / 1000));
  if (lateBySec > EVENT_TOO_OLD_SEC) {
    return { kind: "TOO_OLD", lateBySec };
  }
  return { kind: lateBySec > staleMessageMin * 60 ? "LATE" : "ON_TIME", lateBySec };
}

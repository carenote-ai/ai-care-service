import type { FallDetectedEvent } from "@ai-care/contracts";
import { loadConfig } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  checkClip,
  classifyLateness,
  currentFallConfigResolver,
  EVENT_TOO_OLD_SEC,
  recomputeFallScore,
  verifyFallEvent,
  type FallConfig,
} from "./fall-verification.js";

// 숫자는 설정 파일의 값을 읽어 기대값을 계산합니다(#150 결정: 테스트에 60·30 같은 숫자를 직접 쓰지 않음).
const config = loadConfig();
const fall = config.fall;
/** 클립 전체 길이: 넘어진 때 앞 + 뒤 (#785) */
const clipSec = fall.clip_before_sec + fall.clip_after_sec;
const fullScore = fall.weight_hip_drop + fall.weight_torso_change + fall.weight_box_flip + fall.weight_still;

type Event = z.infer<typeof FallDetectedEvent>;

/** 네 특징이 모두 기준을 넘는 특징값 */
function strongFeatures() {
  return {
    hipDropSpeed: (fall.hip_drop_ratio / fall.hip_drop_window_sec) * 2,
    torsoAngleChangeDeg: fall.torso_change_deg + 10,
    torsoAngleChangeSec: fall.torso_change_window_sec / 2,
    boxRatioFlipped: true,
    stillSec: fall.still_after_lying_sec + 1,
  };
}

function frames(count: number, fps: number, lastPosture: "LYING" | "STANDING" = "LYING") {
  const lm = Array.from({ length: 33 }, () => [0.5, 0.5, 0.9] as [number, number, number]);
  return Array.from({ length: count }, (_, i) => ({
    t: Math.round((i * 1000) / fps),
    posture: i === count - 1 ? lastPosture : ("STANDING" as const),
    lm,
  }));
}

function goodClip() {
  const fps = 15;
  return { fps, startAt: "2026-12-08T05:32:00Z", frames: frames(fps * clipSec, fps) };
}

function event(overrides: { score?: number; features?: object; clip?: object; configVersion?: string } = {}): Event {
  return {
    eventId: "6f1c2c0e-2a54-4f5e-9d0a-3d1f0a7b9c11",
    type: "FALL_DETECTED",
    occurredAt: "2026-12-08T05:32:10Z",
    sentAt: "2026-12-08T05:32:42Z",
    configVersion: overrides.configVersion ?? "v-current",
    payload: {
      confirmedAt: "2026-12-08T05:32:41Z",
      score: overrides.score ?? fullScore,
      features: { ...strongFeatures(), ...overrides.features },
      clip: { ...goodClip(), ...overrides.clip },
    },
  } as Event;
}

describe("점수 재계산 (F-DET-03 서버 최종 확인, 03 F-DET-02 표)", () => {
  it("네 특징이 모두 기준을 넘으면 가중치 합이다", () => {
    expect(recomputeFallScore(strongFeatures(), fullScore, fall)).toBe(fullScore);
  });

  it("기준을 넘지 않은 특징은 더하지 않는다", () => {
    const features = {
      ...strongFeatures(),
      hipDropSpeed: fall.hip_drop_ratio / fall.hip_drop_window_sec, // 기준 '초과'가 아님
      torsoAngleChangeSec: fall.torso_change_window_sec * 2, // 기준 시간 안에 바뀌지 않음
      boxRatioFlipped: false,
      stillSec: fall.still_after_lying_sec, // '초과'가 아님
    };
    expect(recomputeFallScore(features, 0, fall)).toBe(0);
  });

  it("기기 점수가 합보다 정확히 시간대 맥락 가점만큼 클 때만 가점을 더한다", () => {
    expect(recomputeFallScore(strongFeatures(), fullScore + fall.time_context_weight, fall)).toBe(fullScore + fall.time_context_weight);
    expect(recomputeFallScore(strongFeatures(), fullScore + fall.time_context_weight - 1, fall)).toBe(fullScore);
  });
});

describe("좌표 정합성 (할 일 3번)", () => {
  it("정상 좌표는 문제가 없다", () => {
    expect(checkClip(goodClip(), fall)).toEqual([]);
  });

  it("옛 감지 앱의 직전 10초 클립(앞만)도 새 설정(앞 5 + 뒤 5)에서 문제가 없다(#785)", () => {
    const fps = 15;
    const old = { fps, startAt: "2026-12-08T05:32:00Z", frames: frames(fps * 10, fps) };
    expect(checkClip(old, { ...fall, clip_before_sec: 5, clip_after_sec: 5 })).toEqual([]);
  });

  it("옛 감지 앱이 새 설정(앞 5)을 받아 보낸 직전 5초 클립은 프레임이 몇 개 빠져도 문제가 없다(#785)", () => {
    const fps = 15;
    const old = { fps, startAt: "2026-12-08T05:32:00Z", frames: frames(fps * 5 - 10, fps) };
    expect(checkClip(old, { ...fall, clip_before_sec: 5, clip_after_sec: 5 })).toEqual([]);
  });

  it("프레임 수가 fps × clip_before_sec의 절반보다 적으면 FRAME_COUNT", () => {
    const fps = 15;
    const need = Math.ceil((fps * fall.clip_before_sec) / 2);
    expect(checkClip({ fps, startAt: "2026-12-08T05:32:00Z", frames: frames(need, fps) }, fall)).toEqual([]);
    expect(checkClip({ fps, startAt: "2026-12-08T05:32:00Z", frames: frames(need - 1, fps) }, fall)).toContain("FRAME_COUNT");
  });

  it("t가 오름차순이 아니면 TIME_ORDER, 마지막 t가 클립 전체(앞 + 뒤) + 1초를 넘으면 CLIP_TOO_LONG", () => {
    const clip = goodClip();
    const swapped = [...clip.frames];
    [swapped[1], swapped[2]] = [swapped[2]!, swapped[1]!];
    expect(checkClip({ ...clip, frames: swapped }, fall)).toContain("TIME_ORDER");
    const long = clip.frames.map((f, i, all) => (i === all.length - 1 ? { ...f, t: (clipSec + 1) * 1000 + 1 } : f));
    expect(checkClip({ ...clip, frames: long }, fall)).toContain("CLIP_TOO_LONG");
  });

  it("마지막 자세가 STANDING이면 LAST_POSTURE_STANDING, 프레임이 없으면 FRAME_COUNT", () => {
    const fps = 15;
    expect(checkClip({ fps, startAt: "2026-12-08T05:32:00Z", frames: frames(fps * clipSec, fps, "STANDING") }, fall)).toContain(
      "LAST_POSTURE_STANDING",
    );
    expect(checkClip({ fps, startAt: "2026-12-08T05:32:00Z", frames: [] }, fall)).toContain("FRAME_COUNT");
  });
});

describe("서버 최종 확인 결과", () => {
  const resolver = currentFallConfigResolver(config);

  it("점수와 좌표가 맞으면 OK", () => {
    expect(verifyFallEvent(event(), resolver)).toMatchObject({ verification: "OK", reasons: [], isConfigStale: false, recomputedScore: fullScore });
  });

  it("특징값으로 다시 계산한 점수가 임계값보다 낮으면 MISMATCH (기기 점수는 높아도)", () => {
    const result = verifyFallEvent(event({ score: 100, features: { hipDropSpeed: 0, boxRatioFlipped: false, stillSec: 0 } }), resolver);
    expect(result.verification).toBe("MISMATCH");
    expect(result.reasons).toEqual(["SCORE_BELOW_THRESHOLD"]);
  });

  it("좌표가 어긋나면 거부하지 않고 MISMATCH", () => {
    const clip = goodClip();
    const result = verifyFallEvent(event({ clip: { frames: frames(clip.frames.length, clip.fps, "STANDING") } }), resolver);
    expect(result.verification).toBe("MISMATCH");
    expect(result.reasons).toEqual(["CLIP_INCONSISTENT"]);
    expect(result.clipIssues).toEqual(["LAST_POSTURE_STANDING"]);
  });

  it("이벤트의 설정 버전 값으로 계산한다: 직전 버전이면 그 값으로 OK, 보관에 없는 버전이면 MISMATCH와 설정 오래됨", () => {
    // 직전 버전은 임계값이 더 낮았다고 합니다. 지금 값으로는 모자라는 점수가 직전 값으로는 넘습니다.
    const previous: FallConfig = { ...fall, score_threshold: fall.weight_hip_drop };
    const versions = new Map<string, FallConfig>([
      ["v-current", fall],
      ["v-previous", previous],
    ]);
    const byVersion = (v: string) => versions.get(v) ?? null;
    const onlyHipDrop = { torsoAngleChangeDeg: 0, boxRatioFlipped: false, stillSec: 0 };

    expect(verifyFallEvent(event({ score: fall.weight_hip_drop, features: onlyHipDrop }), byVersion).verification).toBe("MISMATCH");
    expect(verifyFallEvent(event({ score: fall.weight_hip_drop, features: onlyHipDrop, configVersion: "v-previous" }), byVersion)).toMatchObject({
      verification: "OK",
      isConfigStale: false,
    });
    expect(verifyFallEvent(event({ configVersion: "v-unknown" }), byVersion)).toMatchObject({
      verification: "MISMATCH",
      reasons: ["CONFIG_VERSION_UNKNOWN"],
      isConfigStale: true,
      recomputedScore: null,
    });
  });

  it("MISMATCH이고 기록의 설정 버전이 서버 현재 버전과 다르면 사유에 CONFIG_STALE을 더한다. OK이거나 같은 버전이면 더하지 않는다 (#406)", () => {
    const bad = { score: 100, features: { hipDropSpeed: 0, boxRatioFlipped: false, stillSec: 0 } };
    expect(verifyFallEvent(event(bad), resolver, "v-new")).toMatchObject({ verification: "MISMATCH", reasons: ["SCORE_BELOW_THRESHOLD", "CONFIG_STALE"] });
    expect(verifyFallEvent(event(bad), resolver, "v-current").reasons).toEqual(["SCORE_BELOW_THRESHOLD"]);
    // 옛 버전으로 계산해 OK인 기록은 표시하지 않음(범위 밖), 서버 버전을 모르면(null) 견주지 않음
    expect(verifyFallEvent(event(), resolver, "v-new")).toMatchObject({ verification: "OK", reasons: [] });
    expect(verifyFallEvent(event(bad), resolver, null).reasons).toEqual(["SCORE_BELOW_THRESHOLD"]);
    expect(verifyFallEvent(event({ configVersion: "v-unknown" }), () => null, "v-new").reasons).toEqual(["CONFIG_VERSION_UNKNOWN", "CONFIG_STALE"]);
  });

  it("중간발표 대체: 설정 버전 보관(#95)이 없는 동안은 어떤 버전이든 지금 설정 값으로 계산한다", () => {
    expect(resolver("anything")).toBe(fall);
  });
});

describe("늦음 판정 (06장 3-1: sentAt − payload.confirmedAt)", () => {
  const confirmedAt = "2026-12-08T05:00:00Z";
  const plus = (sec: number) => new Date(Date.parse(confirmedAt) + sec * 1000).toISOString();
  const staleSec = config.alert.stale_message_min * 60;

  it("stale_message_min 이하이면 제때, 넘으면 늦은 기록", () => {
    expect(classifyLateness(plus(staleSec), confirmedAt, config.alert.stale_message_min)).toEqual({ kind: "ON_TIME", lateBySec: staleSec });
    expect(classifyLateness(plus(staleSec + 60), confirmedAt, config.alert.stale_message_min)).toEqual({ kind: "LATE", lateBySec: staleSec + 60 });
  });

  it("24시간을 넘으면 TOO_OLD", () => {
    expect(classifyLateness(plus(EVENT_TOO_OLD_SEC), confirmedAt, config.alert.stale_message_min).kind).toBe("LATE");
    expect(classifyLateness(plus(EVENT_TOO_OLD_SEC + 3600), confirmedAt, config.alert.stale_message_min).kind).toBe("TOO_OLD");
  });

  it("보낸 시각이 확정 시각보다 앞서면 늦음은 0으로 본다", () => {
    expect(classifyLateness(plus(-30), confirmedAt, config.alert.stale_message_min)).toEqual({ kind: "ON_TIME", lateBySec: 0 });
  });
});

describe("섀도 낙상 모델 점수는 서버 재계산에 쓰지 않는다 (#604, 부록 B 319번)", () => {
  const resolver = currentFallConfigResolver(config);
  const withShadow = (e: Event, shadowModel: unknown) => ({ ...e, payload: { ...e.payload, shadowModel } }) as Event;

  for (const shadowModel of [{ version: "3f9c0a1b7d2e", score: 1 }, { version: "3f9c0a1b7d2e", score: 0 }, { version: null, score: null }]) {
    it(`shadowModel=${JSON.stringify(shadowModel)}가 있어도 결과가 같다 (OK·MISMATCH·좌표 어긋남)`, () => {
      const clip = goodClip();
      for (const base of [
        event(),
        event({ score: 100, features: { hipDropSpeed: 0, boxRatioFlipped: false, stillSec: 0 } }),
        event({ clip: { frames: frames(clip.frames.length, clip.fps, "STANDING") } }),
        event({ configVersion: "v-unknown" }),
      ]) {
        expect(verifyFallEvent(withShadow(base, shadowModel), resolver)).toEqual(verifyFallEvent(base, resolver));
      }
    });
  }
});

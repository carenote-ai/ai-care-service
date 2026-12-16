import { readFileSync } from "node:fs";
import { FallDetectedPayload, type FallFeatures } from "@ai-care/contracts";
import { loadConfig } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import { checkClip, recomputeFallScore, type FallConfig } from "./fall-verification.js";

// 감지 앱(apps/detector-android)의 `FallScoreParityTest`와 같은 파일을 읽어, 앱이 매긴 점수와 서버가 다시 계산한 점수가 같은지 봅니다(#111).
// 어긋나면 정상 낙상이 `MISMATCH`가 되어 119 보류로 갑니다.

const read = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")) as unknown;

const cases = read("fall-score-cases.json") as {
  fall: Partial<FallConfig>;
  cases: Array<{ name: string; features: FallFeatures; score: number }>;
};
/** 견본에 없는 값(임계값, 시간대 가점 등)은 설정 파일의 값을 씁니다. 이 시험의 결과에는 쓰이지 않습니다. */
const fall: FallConfig = { ...loadConfig().fall, ...cases.fall };

describe("감지 앱과 서버의 점수가 같다 (견본 공유)", () => {
  it.each(cases.cases)("$name", ({ features, score }) => {
    expect(recomputeFallScore(features, score, fall)).toBe(score);
  });
});

describe("감지 앱이 합성 좌표로 만든 낙상 이벤트", () => {
  // 견본은 감지 앱 시험이 클립 뒤 길이 0(`clipAfterSec` 기본값)으로 만듭니다(#785).
  const { clip_before_sec, clip_after_sec = 0, payload: raw } = read("fall-detected-payload.json") as { clip_before_sec: number; clip_after_sec?: number; payload: unknown };

  it("계약 형식과 맞고, 다시 계산한 점수가 앱의 점수와 같고, 좌표 정합성에 문제가 없다", () => {
    const payload = FallDetectedPayload.parse(raw);
    expect(recomputeFallScore(payload.features, payload.score, fall)).toBe(payload.score);
    expect(checkClip(payload.clip, { ...fall, clip_before_sec, clip_after_sec })).toEqual([]);
  });
});

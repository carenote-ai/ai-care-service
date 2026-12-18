import { describe, expect, it } from "vitest";
import { LANDMARK_COUNT } from "../messages/skeleton.js";
import { TEST_ANALYSIS_MAX_FRAMES, TestAnalysisRequest, TestAnalysisResponse } from "./index.js";

// 검증용 영상 분석 API 형식 (명세 F-DET-09, 06장 3-13). 시험용 가상 값입니다.
const lm = Array.from({ length: LANDMARK_COUNT }, () => [0.5, 0.5, 0, 0.9]);
const frame = (t: number) => ({ t, lm });
const base = { answer: "FALL", imageWidth: 640, imageHeight: 480, frames: [frame(0), frame(100)] };

describe("`POST /test-analyses` 요청", () => {
  it("정답과 영상 크기와 좌표 프레임을 받는다", () => {
    expect(TestAnalysisRequest.parse(base).frames).toHaveLength(2);
  });

  it("정답은 낙상과 일상 동작 둘뿐이다", () => {
    expect(TestAnalysisRequest.safeParse({ ...base, answer: "DAILY" }).success).toBe(true);
    expect(TestAnalysisRequest.safeParse({ ...base, answer: "OTHER" }).success).toBe(false);
  });

  it("프레임이 없거나 상한을 넘으면 받지 않는다", () => {
    expect(TestAnalysisRequest.safeParse({ ...base, frames: [] }).success).toBe(false);
    const many = Array.from({ length: TEST_ANALYSIS_MAX_FRAMES + 1 }, (_, i) => frame(i));
    expect(TestAnalysisRequest.safeParse({ ...base, frames: many }).success).toBe(false);
  });

  it("t가 늘어나지 않거나 관절이 33개가 아니면 받지 않는다", () => {
    expect(TestAnalysisRequest.safeParse({ ...base, frames: [frame(100), frame(100)] }).success).toBe(false);
    expect(TestAnalysisRequest.safeParse({ ...base, frames: [{ t: 0, lm: lm.slice(1) }] }).success).toBe(false);
  });

  it("영상 크기는 양의 정수다", () => {
    expect(TestAnalysisRequest.safeParse({ ...base, imageWidth: 0 }).success).toBe(false);
  });
});

describe("`POST /test-analyses` 응답", () => {
  it("확정하지 않았으면 점수와 특징값이 null이다", () => {
    const data = { result: "NOT_DETECTED", outcome: "TRUE_NEGATIVE", score: null, features: null, confirmedAtMs: null, analyzedFrames: 120 };
    expect(TestAnalysisResponse.parse(data)).toEqual(data);
  });

  it("낙상으로 확정하면 점수와 특징값을 싣는다", () => {
    const features = { hipDropSpeed: 0.5, torsoAngleChangeDeg: 70, torsoAngleChangeSec: 0.6, boxRatioFlipped: true, stillSec: 31 };
    const data = { result: "FALL_DETECTED", outcome: "TRUE_POSITIVE", score: 75, features, confirmedAtMs: 4200, analyzedFrames: 90 };
    expect(TestAnalysisResponse.parse(data)).toEqual(data);
  });
});

import { loadAppliedConfig } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import type { AuthUser } from "../auth/access.js";
import { analyzeFrames, createTestAnalysisService, outcomeOf } from "./test-analyses.service.js";

// 검증용 영상 분석 서비스 (명세 F-DET-09, 06장 3-13). 시험용 가상 값입니다.
const applied = loadAppliedConfig({ profile: "operation" });
const lm = Array.from({ length: 33 }, () => [0.5, 0.5, 0, 0.9] as [number, number, number, number]);
const request = { answer: "FALL" as const, imageWidth: 640, imageHeight: 480, frames: [{ t: 0, lm }, { t: 100, lm }] };

describe("정답과 결과의 비교", () => {
  it("낙상을 낙상으로 보면 정탐, 놓치면 미탐이다", () => {
    expect(outcomeOf("FALL", true)).toBe("TRUE_POSITIVE");
    expect(outcomeOf("FALL", false)).toBe("FALSE_NEGATIVE");
  });

  it("일상 동작을 낙상으로 보면 오탐, 아니면 정상이다", () => {
    expect(outcomeOf("DAILY", true)).toBe("FALSE_POSITIVE");
    expect(outcomeOf("DAILY", false)).toBe("TRUE_NEGATIVE");
  });
});

describe("좌표 판정 응답", () => {
  it("확정하지 않으면 점수·특징값·확정 시각이 null이고 프레임 수를 돌려준다", () => {
    expect(analyzeFrames(applied.config, request)).toEqual({ result: "NOT_DETECTED", outcome: "FALSE_NEGATIVE", score: null, features: null, confirmedAtMs: null, analyzedFrames: 2 });
  });
});

describe("권한", () => {
  const fakeDb = {} as never;
  const service = createTestAnalysisService({ db: fakeDb, applied });

  it.each(["SOCIAL_WORKER", "CARE_WORKER", "GUARDIAN"] as const)("관리자가 아니면(%s) 거부한다", async (role) => {
    // 역할 확인이 DB 조회보다 먼저라 DB 없이도 거부됩니다.
    await expect(service.analyze({ userId: "u", role } as unknown as AuthUser, request)).rejects.toMatchObject({ code: "AUTH_ROLE_FORBIDDEN" });
  });
});

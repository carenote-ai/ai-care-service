import { describe, expect, it } from "vitest";
import { incidentLines } from "./GuardianCopy.js";

describe("보호자 전달본 있었던 일 줄", () => {
  it("시각이 있으면 시각 순으로 한 줄씩, 앞에 시각을 붙인다", () => {
    expect(
      incidentLines([
        { type: "FALL", detectedAt: "2026-12-08T02:00:00Z", handling: null },
        { type: "FALL", detectedAt: "2026-12-08T01:56:00Z", handling: "FALSE_ALARM" },
      ]),
    ).toEqual(["10:56 · 낙상 의심 · 오탐 처리", "11:00 · 낙상 의심"]);
  });

  it("시각이 없는 같은 사건은 한 줄로 묶고 건수를 붙인다", () => {
    const fall = { type: "FALL" as const, detectedAt: null, handling: null };
    expect(incidentLines([fall, fall, fall, { type: "HELP_REQUEST", detectedAt: null, handling: null }])).toEqual(["낙상 의심 · 3건", "도움 요청"]);
  });

  it("같은 분의 같은 사건도 한 줄로 묶는다", () => {
    const fall = { type: "FALL" as const, detectedAt: "2026-12-08T01:56:10Z", handling: null };
    expect(incidentLines([fall, { ...fall, detectedAt: "2026-12-08T01:56:40Z" }])).toEqual(["10:56 · 낙상 의심 · 2건"]);
  });
});

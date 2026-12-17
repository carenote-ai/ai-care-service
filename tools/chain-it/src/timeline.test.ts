import { describe, expect, it } from "vitest";
import { formatTimeline, type IncidentSnapshot } from "./timeline.js";

const detectedAt = new Date("2026-12-17T00:00:00Z");
const incident: IncidentSnapshot = {
  id: "inc-1",
  status: "NOTIFYING_2ND",
  currentStep: 2,
  timerPhase: "READ",
  timerDueAt: new Date("2026-12-17T00:00:10Z"),
  recheckResult: null,
  isTest: true,
  detectedAt,
};

describe("formatTimeline", () => {
  it("사건의 현재 단계와 이력을 감지 시각 기준 경과로 보여 준다", () => {
    const lines = formatTimeline(incident, [
      { kind: "MODE_STARTED", occurredAt: detectedAt, detail: {} },
      { kind: "STEP_CHANGED", occurredAt: new Date("2026-12-17T00:00:05Z"), detail: { reason: "READ_TIMEOUT", fromStep: 1, toStep: 2, note: "x".repeat(500) } },
    ]);
    expect(lines[0]).toContain("상태 NOTIFYING_2ND, 단계 2, 타이머 READ (+10.0초)");
    expect(lines[0]).toContain("시험 표시 있음");
    expect(lines[2]).toContain("+5.0초  STEP_CHANGED  reason=READ_TIMEOUT fromStep=1 toStep=2");
    // 정해 둔 키만 보여 줌
    expect(lines[2]).not.toContain("xxx");
  });

  it("이력이 없으면 체인이 나아가지 않았다고 알린다", () => {
    expect(formatTimeline(incident, []).join("\n")).toContain("사건 이력 없음");
  });
});

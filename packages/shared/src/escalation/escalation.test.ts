import { describe, expect, it } from "vitest";
import { createEscalationPhaseRegistry, isTimerCurrent, type EscalationPhaseHandler } from "./phase-registry.js";
import { readTimerDueAt } from "./timers.js";

// DB 없이 도는 #103 시험: 지난 타이머 가려내기, 처리기 등록표, 확인 타이머 마감.

const noop: EscalationPhaseHandler = async () => ({ kind: "NO_CHANGE", reason: "TEST" });
const due = new Date("2026-12-07T05:01:00.000Z");

describe("isTimerCurrent", () => {
  const incident = { timerPhase: "READ" as const, currentStep: 1, timerDueAt: due };

  it("다음 동작·단계·마감이 같으면 지금 타이머다", () => {
    expect(isTimerCurrent(incident, { step: 1, phase: "READ", dueAt: due })).toBe(true);
  });

  it("조치 타이머로 바뀌었거나 다음 단계로 넘어갔거나 다시 등록된 타이머면 지난 타이머다", () => {
    expect(isTimerCurrent({ ...incident, timerPhase: "ACTION" }, { step: 1, phase: "READ", dueAt: due })).toBe(false);
    expect(isTimerCurrent({ ...incident, currentStep: 2 }, { step: 1, phase: "READ", dueAt: due })).toBe(false);
    expect(isTimerCurrent(incident, { step: 1, phase: "READ", dueAt: new Date(due.getTime() - 50_000) })).toBe(false);
    expect(isTimerCurrent({ ...incident, timerDueAt: null }, { step: 1, phase: "READ", dueAt: due })).toBe(false);
  });

  it("단계가 없는 사건(늦게 도착한 기록의 재확인)은 단계를 비교하지 않는다", () => {
    expect(isTimerCurrent({ timerPhase: "RECHECK", currentStep: null, timerDueAt: due }, { step: 1, phase: "RECHECK", dueAt: due })).toBe(true);
  });
});

describe("createEscalationPhaseRegistry", () => {
  it("여러 이슈의 처리기를 합치고, 같은 단계가 겹치면 던진다", () => {
    const registry = createEscalationPhaseRegistry({ READ: noop, ACTION: noop }, { RECHECK: noop });
    expect(Object.keys(registry).sort()).toEqual(["ACTION", "READ", "RECHECK"]);
    expect(() => createEscalationPhaseRegistry({ READ: noop }, { READ: noop })).toThrow(/READ/);
  });
});

describe("readTimerDueAt", () => {
  it("단계에 들어간 시각 + alert.read_timeout_sec", () => {
    expect(readTimerDueAt(due, { read_timeout_sec: 60 }).toISOString()).toBe("2026-12-07T05:02:00.000Z");
  });
});

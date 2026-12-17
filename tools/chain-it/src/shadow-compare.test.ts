import { describe, expect, it } from "vitest";
import { compareChainTraces, type ChainTrace } from "./shadow-compare.js";

const base: ChainTrace = {
  events: [
    { kind: "MODE_STARTED", offsetMs: 0 },
    { kind: "STEP_CHANGED", offsetMs: 5_100 },
    { kind: "ESCALATED_119", offsetMs: 30_000 },
  ],
  notices: [
    { type: "INCIDENT_STEP", userId: "a", offsetMs: 300 },
    { type: "INCIDENT_STEP", userId: "b", offsetMs: 5_200 },
  ],
};

describe("섀도 판정 행 유무에 따른 체인 비교", () => {
  it("같은 순서에 시각이 오차 안이면 문제가 없다", () => {
    const other: ChainTrace = { events: base.events.map((e) => ({ ...e, offsetMs: e.offsetMs + 1_200 })), notices: base.notices.map((n) => ({ ...n, offsetMs: n.offsetMs + 800 })) };
    expect(compareChainTraces(base, other)).toEqual([]);
  });

  it("사건 이력 순서가 다르면 알린다", () => {
    const other: ChainTrace = { ...base, events: base.events.slice(0, 2) };
    expect(compareChainTraces(base, other)[0]).toContain("사건 이력 순서가 다름");
  });

  it("1차 알림이 오차보다 늦으면 알린다", () => {
    const other: ChainTrace = { ...base, notices: [{ ...base.notices[0]!, offsetMs: 4_000 }, base.notices[1]!] };
    expect(compareChainTraces(base, other).join()).toContain("1차 알림 시각 차이");
  });

  it("같은 시각 알림의 순서가 바뀌어도 같다", () => {
    const swapped: ChainTrace = { ...base, notices: [{ type: "INCIDENT_STEP", userId: "b", offsetMs: 300 }, { type: "INCIDENT_STEP", userId: "a", offsetMs: 300 }] };
    const same: ChainTrace = { ...base, notices: [{ type: "INCIDENT_STEP", userId: "a", offsetMs: 300 }, { type: "INCIDENT_STEP", userId: "b", offsetMs: 300 }] };
    expect(compareChainTraces(same, swapped)).toEqual([]);
  });

  it("알림 건수가 다르거나 기준 사건에 알림이 없으면 알린다", () => {
    expect(compareChainTraces(base, { ...base, notices: base.notices.slice(0, 1) })[0]).toContain("건수가 다름");
    expect(compareChainTraces({ ...base, notices: [] }, base)[0]).toContain("알림이 없음");
  });
});

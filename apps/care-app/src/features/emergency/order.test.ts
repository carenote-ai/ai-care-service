// 긴급 창 카드 순서(명세 05장 ST-010): 위험 지속 → 상태를 볼 수 없음 → 회복 확인 대기, 같은 묶음은 남은 시간이 짧은 순.
import { describe, expect, it } from "vitest";
import type { IncidentSummary } from "../../api/index.js";
import { cardGroup, formatRemaining, isActiveStatus, sortCards, type EmergencyCard } from "./order.js";

const T0 = Date.parse("2026-12-08T05:00:00Z");

function detail(id: string, patch: Partial<IncidentSummary> & { dueAtSec?: number | null; timer?: NonNullable<IncidentSummary["chain"]>["timer"] } = {}): IncidentSummary {
  const { dueAtSec = 60, timer = "READ", ...rest } = patch;
  return {
    id,
    type: "FALL",
    status: "NOTIFYING_1ST",
    isTest: false,
    detectedAt: new Date(T0).toISOString(),
    recipient: { id: "10000000-0000-4000-8000-000000000001", name: "홍○○" },
    cameras: [],
    chain: { step: 1, timer, dueAt: dueAtSec === null ? null : new Date(T0 + dueAtSec * 1000).toISOString() },
    ...rest,
  };
}
const card = (id: string, d: IncidentSummary | null): EmergencyCard => ({ incidentId: id, detail: d });

describe("cardGroup", () => {
  it("진행 중인 낙상·도움 요청은 위험 지속", () => {
    expect(cardGroup(detail("a"))).toBe("DANGER");
    expect(cardGroup(detail("a", { type: "HELP_REQUEST", status: "NOTIFYING_2ND" }))).toBe("DANGER");
  });
  it("다음 동작이 UNOBSERVED이면 상태를 볼 수 없음", () => {
    expect(cardGroup(detail("a", { status: "NOTIFYING_2ND", timer: "UNOBSERVED" }))).toBe("UNOBSERVED");
  });
  it("RECOVERY_PENDING이면 회복 확인 대기", () => {
    expect(cardGroup(detail("a", { status: "RECOVERY_PENDING", timer: "CLOSE_CHECK" }))).toBe("RECOVERY");
  });
  it("누움 확인 요청은 따로 묶는다", () => {
    expect(cardGroup(detail("a", { type: "LYING_LONG" }))).toBe("LYING");
  });
  it("상세를 받지 못한 카드는 위험 지속으로 본다(놓치는 것보다 위에 둠)", () => {
    expect(cardGroup(null)).toBe("DANGER");
  });
});

describe("sortCards", () => {
  it("위험 지속 → 상태를 볼 수 없음 → 누움 확인 요청 → 회복 확인 대기", () => {
    const cards = [
      card("recovery", detail("recovery", { status: "RECOVERY_PENDING", dueAtSec: 5 })),
      card("lying", detail("lying", { type: "LYING_LONG", dueAtSec: 5 })),
      card("unobserved", detail("unobserved", { status: "NOTIFYING_2ND", timer: "UNOBSERVED", dueAtSec: 5 })),
      card("danger", detail("danger", { dueAtSec: 50 })),
    ];
    expect(sortCards(cards).map((c) => c.incidentId)).toEqual(["danger", "unobserved", "lying", "recovery"]);
  });

  it("같은 묶음 안에서는 남은 시간이 짧은 사건이 위", () => {
    const cards = [card("late", detail("late", { dueAtSec: 55 })), card("soon", detail("soon", { dueAtSec: 10 })), card("mid", detail("mid", { dueAtSec: 30 }))];
    expect(sortCards(cards).map((c) => c.incidentId)).toEqual(["soon", "mid", "late"]);
  });

  it("마감 시각이 없는 카드는 그 묶음의 맨 아래, 서로는 감지 시각이 이른 순", () => {
    const cards = [
      card("none-late", detail("none-late", { dueAtSec: null, detectedAt: new Date(T0 + 5000).toISOString() })),
      card("has", detail("has", { dueAtSec: 40 })),
      card("none-early", detail("none-early", { dueAtSec: null, detectedAt: new Date(T0).toISOString() })),
    ];
    expect(sortCards(cards).map((c) => c.incidentId)).toEqual(["has", "none-early", "none-late"]);
  });

  it("원래 목록을 바꾸지 않는다", () => {
    const cards = [card("b", detail("b", { dueAtSec: 20 })), card("a", detail("a", { dueAtSec: 10 }))];
    sortCards(cards);
    expect(cards.map((c) => c.incidentId)).toEqual(["b", "a"]);
  });
});

describe("isActiveStatus", () => {
  it("조치로 끝나지 않은 사건은 창에 두고, 조치로 끝난 사건만 뺀다(119로 넘어간 사건은 남김)", () => {
    expect(isActiveStatus("NOTIFYING_1ST")).toBe(true);
    expect(isActiveStatus("NOTIFYING_2ND")).toBe(true);
    expect(isActiveStatus("RECOVERY_PENDING")).toBe(true);
    expect(isActiveStatus("ESCALATED_119")).toBe(true);
    expect(isActiveStatus("RESOLVED")).toBe(false);
    expect(isActiveStatus("DISMISSED")).toBe(false);
  });
});

describe("formatRemaining", () => {
  it("분:초로 보이고 0 아래로 내려가지 않는다", () => {
    expect(formatRemaining(T0 + 42_000, T0)).toBe("0:42");
    expect(formatRemaining(T0 + 125_000, T0)).toBe("2:05");
    expect(formatRemaining(T0 - 3000, T0)).toBe("0:00");
  });
});

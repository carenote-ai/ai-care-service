import type { DashboardItem } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { matchesFilter, matchesName, sortDashboard, visibleCards } from "./view.js";

// 이슈 #161: SW-010 카드의 이름 검색·상태 거르기·순서 (명세 04 F-MON-01).

let n = 0;
function card(name: string, overrides: Partial<DashboardItem> = {}): DashboardItem {
  n += 1;
  return {
    id: `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
    name,
    level: "NORMAL",
    badges: [],
    lastMotionAt: null,
    hasVisitLogToday: false,
    devices: { total: 1, offline: 0, tooDark: 0 },
    activeIncident: null,
    ...overrides,
  };
}

describe("sortDashboard", () => {
  it("위험 → 주의 → 정상 순이고 같은 상태 안에서는 이름순이다", () => {
    const items = [card("하○○"), card("나○○", { level: "CAUTION" }), card("가○○"), card("다○○", { level: "DANGER" }), card("라○○", { level: "CAUTION" })];
    expect(sortDashboard(items).map((item) => item.name)).toEqual(["다○○", "나○○", "라○○", "가○○", "하○○"]);
  });

  it("정상이던 카드가 위험으로 바뀌면 맨 위로 온다", () => {
    const items = [card("가○○"), card("나○○"), card("다○○")];
    expect(sortDashboard(items)[0]!.name).toBe("가○○");
    const changed = items.map((item) => (item.name === "다○○" ? { ...item, level: "DANGER" as const } : item));
    expect(sortDashboard(changed)[0]!.name).toBe("다○○");
  });
});

describe("검색과 거르기", () => {
  it("이름 일부로 검색되고 앞뒤 공백은 무시한다", () => {
    expect(matchesName({ name: "홍길순" }, "길")).toBe(true);
    expect(matchesName({ name: "홍길순" }, " 홍길 ")).toBe(true);
    expect(matchesName({ name: "홍길순" }, "김")).toBe(false);
    expect(matchesName({ name: "홍길순" }, "  ")).toBe(true);
  });

  it("상태 거르기는 서버가 준 색으로, 기기 끊김은 끊긴 기기가 있는 카드로 거른다", () => {
    const danger = card("가○○", { level: "DANGER" });
    const offline = card("나○○", { level: "CAUTION", devices: { total: 2, offline: 1, tooDark: 0 } });
    const normal = card("다○○");
    expect(matchesFilter(danger, "DANGER")).toBe(true);
    expect(matchesFilter(normal, "DANGER")).toBe(false);
    expect(matchesFilter(offline, "DEVICE_OFFLINE")).toBe(true);
    expect(matchesFilter(danger, "DEVICE_OFFLINE")).toBe(false);
    expect([danger, offline, normal].filter((item) => matchesFilter(item, "ALL"))).toHaveLength(3);
  });

  it("검색과 거르기를 함께 적용한 뒤 정렬한다", () => {
    const items = [card("김영희", { level: "CAUTION" }), card("김철수"), card("박영수", { level: "DANGER" })];
    expect(visibleCards(items, { query: "영", filter: "ALL" }).map((item) => item.name)).toEqual(["박영수", "김영희"]);
    expect(visibleCards(items, { query: "김", filter: "NORMAL" }).map((item) => item.name)).toEqual(["김철수"]);
  });
});

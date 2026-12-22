import { describe, expect, it } from "vitest";
import { menuFor } from "./menu.js";

const ids = (role: Parameters<typeof menuFor>[0]) => menuFor(role).map((m) => m.screenId);

describe("menuFor: 역할별 메뉴", () => {
  it("세 역할의 메뉴가 서로 다르다", () => {
    expect(ids("CARE_WORKER")).toEqual(["CW-010", "CW-040", "ST-030", "CM-050", "CM-060"]);
    expect(ids("SOCIAL_WORKER")).toEqual(["SW-010", "SW-020", "ST-030", "CM-050", "CM-060"]);
    expect(ids("GUARDIAN")).toEqual(["GD-010", "GD-030", "CM-050", "CM-060"]);
  });

  it("알림함(CM-050)은 세 역할에 모두 보이고, 통계(SW-040)는 모바일 탭에 없다", () => {
    for (const role of ["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN"] as const) {
      expect(ids(role)).toContain("CM-050");
      expect(ids(role)).not.toContain("SW-040");
    }
  });

  it("통계(SW-040)는 사회복지사의 PC 왼쪽 메뉴에만 있다(모바일은 내 정보 안, 부록 B 64번)", () => {
    const wideIds = (role: Parameters<typeof menuFor>[0]) => menuFor(role, { wide: true }).map((m) => m.screenId);
    expect(wideIds("SOCIAL_WORKER")).toEqual(["SW-010", "SW-020", "ST-030", "SW-040", "CM-050", "CM-060"]);
    expect(wideIds("CARE_WORKER")).not.toContain("SW-040");
    expect(wideIds("GUARDIAN")).not.toContain("SW-040");
  });

  it("메뉴마다 아이콘이 달라, 통계와 알림이 같은 모양으로 읽히지 않는다(이슈 1098)", () => {
    for (const role of ["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN"] as const) {
      const icons = menuFor(role, { wide: true }).map((m) => m.icon);
      expect(new Set(icons).size).toBe(icons.length);
    }
  });

  it("사회복지사의 하단 탭은 5개를 넘지 않는다(통계는 내 정보 안, 부록 B 64번)", () => {
    expect(menuFor("SOCIAL_WORKER").length).toBeLessThanOrEqual(5);
  });

  it("관리자·대상자에는 메뉴가 없다", () => {
    expect(menuFor("ADMIN")).toEqual([]);
    expect(menuFor("RECIPIENT")).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";
import { versionForAudit } from "./security-events.js";

// 보안 이벤트 `detail`의 버전 칸(#406). 기기가 보낸 문자열이라 감사 로그의 개인정보 검사에 걸리는 값은 null로 둡니다.
describe("versionForAudit", () => {
  it("버전 모양은 그대로 둔다", () => {
    expect(versionForAudit("1.0.0")).toBe("1.0.0");
    expect(versionForAudit("0b4475dfc484")).toBe("0b4475dfc484");
    expect(versionForAudit("2026-12-01.1")).toBe("2026-12-01.1");
  });

  it("비었거나, 버전 모양이 아니거나, 전화번호 모양이면 null", () => {
    expect(versionForAudit(null)).toBeNull();
    expect(versionForAudit(undefined)).toBeNull();
    expect(versionForAudit("")).toBeNull();
    expect(versionForAudit("가명 대상자")).toBeNull();
    expect(versionForAudit("x".repeat(65))).toBeNull();
    expect(versionForAudit("010-1234-5678")).toBeNull();
    expect(versionForAudit("v.01012345678")).toBeNull();
  });
});

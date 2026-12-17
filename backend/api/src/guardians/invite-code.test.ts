import { GuardianInviteCode, formatGuardianInviteCode } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { assertGuardianInviteUsable, generateGuardianInviteCode, guardianInviteStatusOf, hashGuardianInviteCode } from "./invite-code.js";

const at = (iso: string) => new Date(iso);
const NOW = at("2026-12-16T12:00:00Z");
const pending = { usedAt: null, cancelledAt: null, expiresAt: at("2026-12-16T12:00:01Z") };

describe("보호자 초대 코드 (#119)", () => {
  it("만든 코드는 계약 형식에 맞고 매번 다르다", () => {
    const codes = Array.from({ length: 200 }, generateGuardianInviteCode);
    for (const code of codes) expect(GuardianInviteCode.parse(code)).toBe(code);
    expect(new Set(codes).size).toBe(200);
  });

  it("해시는 원문을 담지 않고, 화면 모양(`-`)이나 소문자로 넣어도 같다", () => {
    const code = generateGuardianInviteCode();
    const hash = hashGuardianInviteCode(code);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashGuardianInviteCode(formatGuardianInviteCode(code).toLowerCase())).toBe(hash);
  });

  it("상태는 사용됨 → 취소됨 → 만료 → 대기 순서이고, 만료 시각과 같은 시각이면 만료다", () => {
    expect(guardianInviteStatusOf(pending, NOW)).toBe("PENDING");
    expect(guardianInviteStatusOf({ ...pending, expiresAt: NOW }, NOW)).toBe("EXPIRED");
    expect(guardianInviteStatusOf({ ...pending, expiresAt: NOW, cancelledAt: NOW }, NOW)).toBe("CANCELLED");
    expect(guardianInviteStatusOf({ expiresAt: NOW, cancelledAt: NOW, usedAt: NOW }, NOW)).toBe("USED");
  });

  it("쓴 코드는 `REGISTRATION_CODE_USED`, 만료·취소·없는 코드는 `REGISTRATION_CODE_EXPIRED`", () => {
    const codeOf = (invite: Parameters<typeof guardianInviteStatusOf>[0] | null) => {
      try {
        assertGuardianInviteUsable(invite, NOW);
        return null;
      } catch (error) {
        return (error as { code: string }).code;
      }
    };
    expect(codeOf(pending)).toBeNull();
    expect(codeOf({ ...pending, usedAt: NOW })).toBe("REGISTRATION_CODE_USED");
    expect(codeOf({ ...pending, cancelledAt: NOW })).toBe("REGISTRATION_CODE_EXPIRED");
    expect(codeOf({ ...pending, expiresAt: NOW })).toBe("REGISTRATION_CODE_EXPIRED");
    expect(codeOf(null)).toBe("REGISTRATION_CODE_EXPIRED");
  });
});

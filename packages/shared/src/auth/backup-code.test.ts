import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { BACKUP_CODE_COUNT, generateBackupCode, hashBackupCode, normalizeBackupCode } from "./backup-code.js";

// 관리자 백업 코드의 모양과 해시 (F-AUTH-12, #172)

describe("관리자 백업 코드", () => {
  it("발급 개수는 명세대로 10개다", () => {
    expect(BACKUP_CODE_COUNT).toBe(10);
  });

  it("4자씩 네 묶음이고 헷갈리는 글자(0·1·I·L·O·U)가 없다", () => {
    for (let i = 0; i < 200; i += 1) {
      const code = generateBackupCode();
      expect(code).toMatch(/^[2-9A-HJKMNP-TV-Z]{4}(-[2-9A-HJKMNP-TV-Z]{4}){3}$/);
    }
  });

  it("만들 때마다 다른 값이다", () => {
    const codes = new Set(Array.from({ length: 1000 }, () => generateBackupCode()));
    expect(codes.size).toBe(1000);
  });

  it("공백·하이픈·소문자는 같은 코드로 읽고, 모양이 틀리면 null이다", () => {
    const code = generateBackupCode();
    const compact = code.replace(/-/g, "");
    expect(normalizeBackupCode(code)).toBe(compact);
    expect(normalizeBackupCode(` ${code.toLowerCase().replace(/-/g, " ")} `)).toBe(compact);
    expect(normalizeBackupCode("")).toBeNull();
    expect(normalizeBackupCode(`${code}A`)).toBeNull();
    expect(normalizeBackupCode(compact.slice(0, 15) + "0")).toBeNull();
    expect(normalizeBackupCode("123456")).toBeNull();
  });

  it("해시는 원문을 담지 않고, 같은 계정·같은 코드면 같고 계정이 다르면 다르다", () => {
    const code = generateBackupCode();
    const user = randomUUID();
    const hash = hashBackupCode(user, code);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(code.replace(/-/g, ""));
    expect(hashBackupCode(user, code.toLowerCase())).toBe(hash);
    expect(hashBackupCode(randomUUID(), code)).not.toBe(hash);
    expect(hashBackupCode(user, "틀린 모양")).toBeNull();
  });
});

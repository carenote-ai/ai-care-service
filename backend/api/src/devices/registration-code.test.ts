import { loadConfig } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import { generateDeviceRegistrationCode, hashDeviceRegistrationCode, registrationCodeStatusOf } from "./registration-code.js";

// 등록 코드의 생성·해시·상태 판정 (이슈 #94). DB를 쓰는 검증 함수(`verifyDeviceRegistrationCode`)는 `device-management.db.test.ts`가 봅니다.
// 유효 시간은 설정 파일(`auth.device_code_ttl_min`)에서 읽습니다.

const ttlMs = loadConfig().auth.device_code_ttl_min * 60_000;

describe("등록 코드 만들기", () => {
  it("만들 때마다 다르고, 주소에 넣어도 되는 글자만 쓴다", () => {
    const codes = new Set(Array.from({ length: 50 }, () => generateDeviceRegistrationCode()));
    expect(codes.size).toBe(50);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
  });

  it("DB에 두는 값은 원문이 아니라 SHA-256 해시다", () => {
    const code = generateDeviceRegistrationCode();
    const hash = hashDeviceRegistrationCode(code);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(code);
    expect(hashDeviceRegistrationCode(code)).toBe(hash);
    expect(hashDeviceRegistrationCode(generateDeviceRegistrationCode())).not.toBe(hash);
  });
});

describe("등록 코드 상태 `registrationCodeStatusOf`", () => {
  const issuedAt = new Date("2026-12-10T01:00:00Z");
  const expiresAt = new Date(issuedAt.getTime() + ttlMs);

  it("유효 시간 안이면 대기다", () => {
    expect(registrationCodeStatusOf({ usedAt: null, expiresAt }, issuedAt)).toBe("PENDING");
    expect(registrationCodeStatusOf({ usedAt: null, expiresAt }, new Date(expiresAt.getTime() - 1))).toBe("PENDING");
  });

  it("유효 시간(설정값 10분)이 지나면 만료다", () => {
    expect(registrationCodeStatusOf({ usedAt: null, expiresAt }, expiresAt)).toBe("EXPIRED");
    expect(registrationCodeStatusOf({ usedAt: null, expiresAt }, new Date(expiresAt.getTime() + 1))).toBe("EXPIRED");
  });

  it("쓴 코드는 만료 시각이 지나도 사용됨이다", () => {
    expect(registrationCodeStatusOf({ usedAt: issuedAt, expiresAt }, issuedAt)).toBe("USED");
    expect(registrationCodeStatusOf({ usedAt: issuedAt, expiresAt }, new Date(expiresAt.getTime() + ttlMs))).toBe("USED");
  });
});

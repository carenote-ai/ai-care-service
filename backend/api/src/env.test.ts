import { describe, expect, it } from "vitest";
import { readEnv } from "./env.js";

describe("API 환경변수", () => {
  it("DB_URL만 있으면 기본값으로 읽는다", () => {
    expect(readEnv({ DB_URL: "postgres://x" })).toEqual({ DB_URL: "postgres://x", DB_POOL_MAX: 10, API_PORT: 3000, LOG_LEVEL: "info" });
  });

  it("토큰 서명 키는 있으면 읽고 없어도 된다", () => {
    expect(readEnv({ DB_URL: "postgres://x", AUTH_JWT_SECRET: "test-only-secret" }).AUTH_JWT_SECRET).toBe("test-only-secret");
    expect(readEnv({ DB_URL: "postgres://x" }).AUTH_JWT_SECRET).toBeUndefined();
  });

  it("DB_URL이 없으면 키 이름만 알리고 실패한다", () => {
    expect(() => readEnv({})).toThrow("DB_URL");
  });

  it("DB_POOL_MAX는 1 이상의 정수만 받고, 아니면 키 이름을 알리고 실패한다", () => {
    expect(readEnv({ DB_URL: "postgres://x", DB_POOL_MAX: "5" }).DB_POOL_MAX).toBe(5);
    expect(readEnv({ DB_URL: "postgres://x", DB_POOL_MAX: "" }).DB_POOL_MAX).toBe(10);
    for (const value of ["0", "-1", "2.5", "abc"]) {
      expect(() => readEnv({ DB_URL: "postgres://x", DB_POOL_MAX: value }), value).toThrow("DB_POOL_MAX");
    }
  });

  it("실패 메시지에 값을 적지 않는다", () => {
    try {
      readEnv({ DB_URL: "postgres://user:secret-pw@host/db", API_PORT: "abc" });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toContain("API_PORT");
      expect((error as Error).message).not.toContain("secret-pw");
    }
  });
});

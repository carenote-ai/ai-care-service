import { describe, expect, it } from "vitest";
import { readEnv } from "./env.js";

describe("API 환경변수", () => {
  it("DB_URL만 있으면 기본값으로 읽는다", () => {
    expect(readEnv({ DB_URL: "postgres://x" })).toEqual({ DB_URL: "postgres://x", API_PORT: 3000, LOG_LEVEL: "info" });
  });

  it("토큰 서명 키는 있으면 읽고 없어도 된다", () => {
    expect(readEnv({ DB_URL: "postgres://x", AUTH_JWT_SECRET: "test-only-secret" }).AUTH_JWT_SECRET).toBe("test-only-secret");
    expect(readEnv({ DB_URL: "postgres://x" }).AUTH_JWT_SECRET).toBeUndefined();
  });

  it("DB_URL이 없으면 키 이름만 알리고 실패한다", () => {
    expect(() => readEnv({})).toThrow("DB_URL");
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

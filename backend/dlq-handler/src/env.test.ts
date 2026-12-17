import { describe, expect, it } from "vitest";
import { canRunSweep, readEnv } from "./env.js";

describe("dlq-handler 환경변수", () => {
  it("값이 없으면 기본 포트(3002)를 쓴다", () => {
    expect(readEnv({}).DLQ_HANDLER_PORT).toBe(3002);
  });

  it("포트가 숫자가 아니면 키 이름만 알리고 실패한다", () => {
    expect(() => readEnv({ DLQ_HANDLER_PORT: "abc" })).toThrow("DLQ_HANDLER_PORT");
  });

  it("REDIS_URL이 있을 때만 주기 점검을 켠다(없으면 재확인이 판정 불가가 되어 정상일 때도 119가 늦어짐)", () => {
    expect(canRunSweep(readEnv({}))).toBe(false);
    expect(canRunSweep(readEnv({ REDIS_URL: "redis://127.0.0.1:6379" }))).toBe(true);
  });
});

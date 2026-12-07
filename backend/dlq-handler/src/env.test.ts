import { describe, expect, it } from "vitest";
import { readEnv } from "./env.js";

describe("dlq-handler 환경변수", () => {
  it("값이 없으면 기본 포트(3002)를 쓴다", () => {
    expect(readEnv({}).DLQ_HANDLER_PORT).toBe(3002);
  });

  it("포트가 숫자가 아니면 키 이름만 알리고 실패한다", () => {
    expect(() => readEnv({ DLQ_HANDLER_PORT: "abc" })).toThrow("DLQ_HANDLER_PORT");
  });
});

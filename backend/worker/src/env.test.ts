import { describe, expect, it } from "vitest";
import { readEnv } from "./env.js";

describe("worker 환경변수", () => {
  it("값이 없으면 기본 포트(3001)를 쓴다", () => {
    expect(readEnv({}).WORKER_PORT).toBe(3001);
  });

  it("포트가 숫자가 아니면 키 이름만 알리고 실패한다", () => {
    expect(() => readEnv({ WORKER_PORT: "abc" })).toThrow("WORKER_PORT");
  });
});

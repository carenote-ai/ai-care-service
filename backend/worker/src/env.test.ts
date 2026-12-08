import { createLogger } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import { readEnv, warnIfAckTokenSecretMissing } from "./env.js";

describe("worker 환경변수", () => {
  it("값이 없으면 기본 포트(3001)를 쓴다", () => {
    expect(readEnv({}).WORKER_PORT).toBe(3001);
  });

  it("포트가 숫자가 아니면 키 이름만 알리고 실패한다", () => {
    expect(() => readEnv({ WORKER_PORT: "abc" })).toThrow("WORKER_PORT");
  });

  describe("ackToken 서명 키 경고 (#304)", () => {
    const capture = () => {
      const lines: string[] = [];
      return { lines, logger: createLogger({ service: "worker", write: (line) => void lines.push(line) }) };
    };

    it("AUTH_JWT_SECRET이 없으면 키 이름이 든 경고를 한 번 남긴다", () => {
      const { lines, logger } = capture();
      warnIfAckTokenSecretMissing(readEnv({}), logger);
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ level: "warn", service: "worker", key: "AUTH_JWT_SECRET" });
    });

    it("키가 있으면 아무것도 남기지 않는다 (값도 남지 않는다)", () => {
      const { lines, logger } = capture();
      const secret = "worker-test-secret-value";
      warnIfAckTokenSecretMissing(readEnv({ AUTH_JWT_SECRET: secret }), logger);
      expect(lines).toEqual([]);
    });
  });
});

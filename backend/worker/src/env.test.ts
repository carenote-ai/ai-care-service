import { createLogger } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import { readEnv, resolvePushProvider, warnIfAckTokenSecretMissing } from "./env.js";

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
  describe("푸시 발송기 고르기 (#98 중간발표)", () => {
    const capture = () => {
      const lines: string[] = [];
      return { lines, logger: createLogger({ service: "worker", write: (line) => void lines.push(line) }) };
    };
    const exists = () => true;
    const missing = () => false;

    it("PUSH_PROVIDER가 비어 있거나 console·fake면 기록 발송기만 쓰고 경고도 없다", () => {
      for (const value of [undefined, "", "console", "fake"]) {
        const { lines, logger } = capture();
        expect(resolvePushProvider(readEnv(value === undefined ? {} : { PUSH_PROVIDER: value }), logger, exists)).toBe("console");
        expect(lines).toEqual([]);
      }
    });

    it("알 수 없는 값(예: FCM)이면 기록 발송기로 동작하되 키 이름만 경고한다(값은 남기지 않는다)", () => {
      const { lines, logger } = capture();
      expect(resolvePushProvider(readEnv({ PUSH_PROVIDER: "FCM" }), logger, exists)).toBe("console");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toMatchObject({ level: "warn", key: "PUSH_PROVIDER" });
      expect(lines[0]).not.toContain('"FCM"');
    });

    it("fcm이고 키 파일이 있으면 fcm이다", () => {
      const { lines, logger } = capture();
      expect(resolvePushProvider(readEnv({ PUSH_PROVIDER: "fcm", GOOGLE_APPLICATION_CREDENTIALS: "/secret/path/key.json" }), logger, exists)).toBe("fcm");
      expect(lines).toEqual([]);
    });

    it("fcm인데 키 경로가 없거나 파일이 없으면 키 이름만 경고하고 기록 발송기로 동작한다(경로 값은 남기지 않는다)", () => {
      for (const env of [{ PUSH_PROVIDER: "fcm" }, { PUSH_PROVIDER: "fcm", GOOGLE_APPLICATION_CREDENTIALS: "/secret/path/key.json" }]) {
        const { lines, logger } = capture();
        expect(resolvePushProvider(readEnv(env), logger, missing)).toBe("console");
        expect(lines).toHaveLength(1);
        expect(JSON.parse(lines[0]!)).toMatchObject({ level: "warn", key: "GOOGLE_APPLICATION_CREDENTIALS" });
        expect(lines[0]).not.toContain("/secret/path");
      }
    });
  });
});

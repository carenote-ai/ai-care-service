import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { createLogger } from "../logger.js";
import { createEmergencyCallFromEnv, createLazyEmergencyEscalation } from "./runtime.js";

const config = loadConfig();
const sendOpsAlert = async () => ({ status: "SENT" as const, attempts: 1 });
const db = {} as never;
const key = randomBytes(32).toString("base64");

describe("119 접수 함수 켜기 (환경변수)", () => {
  const make = (env: NodeJS.ProcessEnv) => {
    const lines: string[] = [];
    const emergency = createEmergencyCallFromEnv({ service: "worker", env, config, logger: createLogger({ service: "test", write: (l) => lines.push(l) }), db, sendOpsAlert });
    return { emergency, lines };
  };

  it("암호화 키와 관리자 웹 주소가 있으면 켜지고 웹훅은 가짜 구현이다", () => {
    const { emergency, lines } = make({ FIELD_ENCRYPTION_LOCAL_KEY: key, ADMIN_WEB_BASE_URL: "https://admin.example.test" });
    expect(emergency).not.toBeNull();
    expect(lines.join("\n")).toContain("가짜 구현");
  });

  it("키가 없거나 맞지 않으면 켜지지 않고 키 이름만 알린다", () => {
    for (const env of [{ ADMIN_WEB_BASE_URL: "https://admin.example.test" }, { FIELD_ENCRYPTION_LOCAL_KEY: "AAAA", ADMIN_WEB_BASE_URL: "https://admin.example.test" }]) {
      const { emergency, lines } = make(env);
      expect(emergency).toBeNull();
      expect(lines.join("\n")).toContain("FIELD_ENCRYPTION_LOCAL_KEY");
      expect(lines.join("\n")).not.toContain("AAAA");
    }
  });

  it("관리자 웹 기본 주소가 없으면 켜지지 않는다. 운영(production)에서는 로컬 키로 켜지 않는다", () => {
    expect(make({ FIELD_ENCRYPTION_LOCAL_KEY: key }).emergency).toBeNull();
    expect(make({ FIELD_ENCRYPTION_LOCAL_KEY: key, ADMIN_WEB_BASE_URL: "https://admin.example.test", NODE_ENV: "production" }).emergency).toBeNull();
  });

  it("운영에서 FIELD_ENCRYPTION_KMS_KEY_ID가 있으면 KMS로 켜지고(api·worker·dlq-handler), 없으면 로컬 키가 있어도 켜지지 않는다 (#358)", () => {
    const base = { NODE_ENV: "production", ADMIN_WEB_BASE_URL: "https://admin.example.test", FIELD_ENCRYPTION_LOCAL_KEY: key };
    const createKms = () => ({ encrypt: async () => new Uint8Array(), decrypt: async () => new Uint8Array() });
    for (const service of ["api", "worker", "dlq-handler"] as const) {
      const on = createEmergencyCallFromEnv({ service, env: { ...base, FIELD_ENCRYPTION_KMS_KEY_ID: "alias/test-key" }, config, logger: createLogger({ service: "test", write: () => {} }), db, sendOpsAlert, createKms });
      expect(on).not.toBeNull();
      const lines: string[] = [];
      const off = createEmergencyCallFromEnv({ service, env: base, config, logger: createLogger({ service: "test", write: (l) => lines.push(l) }), db, sendOpsAlert, createKms });
      expect(off).toBeNull();
      expect(lines.join("\n")).toContain("FIELD_ENCRYPTION_KMS_KEY_ID");
      expect(lines.join("\n")).not.toContain(key);
    }
  });

  it("웹훅 설정이 틀리면 켜지 않고 던진다(주소 값은 오류에 없음)", () => {
    expect(() => make({ FIELD_ENCRYPTION_LOCAL_KEY: key, ADMIN_WEB_BASE_URL: "https://admin.example.test", MOCK_119_PROVIDER: "discord" })).toThrow("DISCORD_119_WEBHOOK_URL");
  });
});

describe("2단계 예약 실패의 119 전환 자리", () => {
  it("119 접수 함수가 켜져 있지 않으면 아무것도 하지 않고 오류 로그만 남긴다", async () => {
    const lines: string[] = [];
    const lazy = createLazyEmergencyEscalation(createLogger({ service: "test", write: (l) => lines.push(l) }));
    expect(await lazy.escalateTo119({} as never, { id: "0b2f6c9e-7c7e-4b6e-8f0e-5f6f7a1d2c3b" })).toEqual({ kind: "NO_CHANGE" });
    expect(lines.join("\n")).toContain("119 접수 함수가 켜져 있지 않아");
  });
});

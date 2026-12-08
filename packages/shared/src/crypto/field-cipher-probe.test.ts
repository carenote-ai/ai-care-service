import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createLogger } from "../logger.js";
import type { OpsAlertInput } from "../ops-alert/catalog.js";
import { probeFieldCipher } from "./field-cipher-probe.js";
import { createFieldCipherFromEnv, type KmsLike } from "./field-cipher.js";

const KEY_ID = "alias/test-key";

/** 가짜 KMS. `fail`을 주면 encrypt가 그 이름의 오류를 던집니다(문구에는 키 ARN이 들어 있다고 가정). */
function fakeKms(fail?: string) {
  const calls: { op: string; purpose: string | undefined }[] = [];
  const kms: KmsLike = {
    async encrypt({ plaintext, context }) {
      calls.push({ op: "encrypt", purpose: context.purpose });
      if (fail) {
        const error = new Error("User is not authorized to perform kms:Encrypt on resource arn:aws:kms:secret");
        error.name = fail;
        throw error;
      }
      return Buffer.from(plaintext).reverse();
    },
    async decrypt({ ciphertext, context }) {
      calls.push({ op: "decrypt", purpose: context.purpose });
      return Buffer.from(ciphertext).reverse();
    },
  };
  return { calls, createKms: () => kms };
}

function harness(service: "api" | "worker" | "dlq-handler", env: NodeJS.ProcessEnv, fail?: string) {
  const { calls, createKms } = fakeKms(fail);
  const lines: string[] = [];
  const alerts: OpsAlertInput[] = [];
  const run = () =>
    probeFieldCipher({
      service,
      fieldCipher: createFieldCipherFromEnv(service, { env, createKms }),
      logger: createLogger({ service: "test", write: (l) => lines.push(l) }),
      sendOpsAlert: async (input) => {
        alerts.push(input);
        return { status: "SENT", attempts: 1 };
      },
      now: () => new Date("2026-12-08T09:00:00Z"),
    });
  return { run, calls, lines, alerts };
}

describe("KMS 시작 점검 (probeFieldCipher)", () => {
  it("api: emergency_call 암호화와 address 왕복을 하고 성공 로그를 남긴다. 운영 알림은 없다", async () => {
    const h = harness("api", { NODE_ENV: "production", FIELD_ENCRYPTION_KMS_KEY_ID: KEY_ID });
    await expect(h.run()).resolves.toEqual({ status: "OK" });
    expect(h.calls).toEqual([
      { op: "encrypt", purpose: "emergency_call" },
      { op: "encrypt", purpose: "address" },
      { op: "decrypt", purpose: "address" },
    ]);
    expect(h.lines.join("\n")).toContain("KMS 시작 점검 성공");
    expect(h.alerts).toEqual([]);
  });

  for (const service of ["worker", "dlq-handler"] as const) {
    it(`${service}: emergency_call 암호화만 한다(address는 암호화 권한이 없음)`, async () => {
      const h = harness(service, { NODE_ENV: "production", FIELD_ENCRYPTION_KMS_KEY_ID: KEY_ID });
      await expect(h.run()).resolves.toEqual({ status: "OK" });
      expect(h.calls).toEqual([{ op: "encrypt", purpose: "emergency_call" }]);
    });
  }

  it("실패하면 던지지 않고 환경변수 이름·errType만 로그에 남기고 CONFIG_INVALID 운영 알림을 보낸다", async () => {
    const h = harness("worker", { NODE_ENV: "production", FIELD_ENCRYPTION_KMS_KEY_ID: KEY_ID, AWS_REGION: "ap-northeast-2" }, "AccessDeniedException");
    await expect(h.run()).resolves.toEqual({ status: "FAILED", errType: "AccessDeniedException" });
    const log = h.lines.join("\n");
    expect(log).toContain("KMS 시작 점검 실패");
    expect(log).toContain("FIELD_ENCRYPTION_KMS_KEY_ID");
    expect(log).toContain("AccessDeniedException");
    expect(log).not.toContain(KEY_ID);
    expect(log).not.toContain("arn:");
    expect(h.alerts).toEqual([{ kind: "CONFIG_INVALID", reason: "FIELD_KMS_PROBE_FAILED", discriminator: "kms-probe:worker:2026-12-08" }]);
  });

  it("운영 알림 함수가 던져도 점검은 던지지 않는다", async () => {
    const { createKms } = fakeKms("NotFoundException");
    const result = await probeFieldCipher({
      service: "dlq-handler",
      fieldCipher: createFieldCipherFromEnv("dlq-handler", { env: { FIELD_ENCRYPTION_KMS_KEY_ID: KEY_ID }, createKms }),
      logger: createLogger({ service: "test", write: () => {} }),
      sendOpsAlert: async () => {
        throw new Error("boom");
      },
    });
    expect(result).toEqual({ status: "FAILED", errType: "NotFoundException" });
  });

  it("로컬 키 방식이나 암호화가 없으면 아무것도 하지 않는다", async () => {
    for (const env of [{ FIELD_ENCRYPTION_LOCAL_KEY: randomBytes(32).toString("base64") }, {}, { NODE_ENV: "production" }]) {
      const h = harness("api", env);
      await expect(h.run()).resolves.toEqual({ status: "SKIPPED" });
      expect(h.calls).toEqual([]);
      expect(h.lines).toEqual([]);
      expect(h.alerts).toEqual([]);
    }
  });
});

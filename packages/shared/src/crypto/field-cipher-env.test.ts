import { randomBytes } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { awsKms, createFieldCipherFromEnv, type CipherService, type KmsLike } from "./field-cipher.js";

// AWS SDK 대신 보낸 명령만 기록하는 가짜. `awsKms`가 KMS에 보내는 `KeyId`·`EncryptionContext`를 확인합니다.
const sent = vi.hoisted(() => [] as { name: string; input: Record<string, unknown>; region: string | undefined }[]);
vi.mock("@aws-sdk/client-kms", () => {
  class KMSClient {
    constructor(readonly config: { region?: string }) {}
    async send(command: { name: string; input: Record<string, unknown> }) {
      sent.push({ ...command, region: this.config.region });
      if (command.name === "Encrypt") return { CiphertextBlob: Buffer.from(command.input.Plaintext as Uint8Array).reverse() };
      return { Plaintext: Buffer.from(command.input.CiphertextBlob as Uint8Array).reverse() };
    }
  }
  const command = (name: string) =>
    class {
      readonly name = name;
      constructor(readonly input: Record<string, unknown>) {}
    };
  return { KMSClient, EncryptCommand: command("Encrypt"), DecryptCommand: command("Decrypt") };
});

const localKey = randomBytes(32).toString("base64");

function fakeKms() {
  const calls: { op: string; keyId?: string; context: Record<string, string>; region: string | undefined }[] = [];
  const createKms = (region?: string): KmsLike => ({
    async encrypt({ keyId, plaintext, context }) {
      calls.push({ op: "encrypt", keyId, context, region });
      return Buffer.from(plaintext).reverse();
    },
    async decrypt({ ciphertext, context }) {
      calls.push({ op: "decrypt", context, region });
      return Buffer.from(ciphertext).reverse();
    },
  });
  return { calls, createKms };
}

/** 서비스마다 IAM이 암호화를 허용하는 purpose (이슈 #358 표) */
const ENCRYPT_PURPOSE: Record<CipherService, "phone" | "emergency_call"> = { api: "phone", worker: "emergency_call", "dlq-handler": "emergency_call" };

beforeEach(() => {
  sent.length = 0;
});

describe("환경변수로 암호화 방식 고르기 (createFieldCipherFromEnv, #358)", () => {
  for (const service of ["api", "worker", "dlq-handler"] as const) {
    it(`${service}: FIELD_ENCRYPTION_KMS_KEY_ID가 있으면 운영에서도 KMS를 고르고 KeyId·{ purpose }로 요청한다`, async () => {
      const { calls, createKms } = fakeKms();
      const env = { NODE_ENV: "production", FIELD_ENCRYPTION_KMS_KEY_ID: "alias/test-key", FIELD_ENCRYPTION_LOCAL_KEY: localKey, AWS_REGION: "ap-northeast-2" };
      const result = createFieldCipherFromEnv(service, { env, createKms });
      if (!result.ok) throw new Error("KMS 방식이 골라져야 합니다");
      expect(result.kind).toBe("kms");
      const purpose = ENCRYPT_PURPOSE[service];
      const enc = await result.cipher.encrypt(purpose, "평문");
      expect(enc.startsWith("kms:v1:")).toBe(true);
      expect(calls).toEqual([{ op: "encrypt", keyId: "alias/test-key", context: { purpose }, region: "ap-northeast-2" }]);
    });
  }

  it("운영에서 KMS 키 ID가 없으면 로컬 키가 있어도 만들지 않고, 넣어야 할 키 이름만 알린다", () => {
    for (const env of [
      { NODE_ENV: "production", FIELD_ENCRYPTION_LOCAL_KEY: localKey },
      { NODE_ENV: "production", FIELD_ENCRYPTION_LOCAL_KEY: localKey, FIELD_ENCRYPTION_KMS_KEY_ID: "  " },
    ]) {
      expect(createFieldCipherFromEnv("api", { env })).toEqual({ ok: false, missingKey: "FIELD_ENCRYPTION_KMS_KEY_ID" });
    }
  });

  it("로컬은 KMS 키 ID가 없으면 지금처럼 로컬 키를 쓰고, 로컬 키가 없거나 틀리면 만들지 않는다", async () => {
    const result = createFieldCipherFromEnv("api", { env: { FIELD_ENCRYPTION_LOCAL_KEY: localKey } });
    if (!result.ok) throw new Error("로컬 방식이 골라져야 합니다");
    expect(result.kind).toBe("local");
    const enc = await result.cipher.encrypt("phone", "010-0000-0000");
    expect(enc.startsWith("local:v1:")).toBe(true);
    await expect(result.cipher.decrypt("phone", enc)).resolves.toBe("010-0000-0000");
    for (const env of [{}, { FIELD_ENCRYPTION_LOCAL_KEY: "AAAA" }]) {
      expect(createFieldCipherFromEnv("api", { env })).toEqual({ ok: false, missingKey: "FIELD_ENCRYPTION_LOCAL_KEY" });
    }
  });

  it("PURPOSE_POLICY는 KMS 방식에서도 그대로다(worker는 address를 암호화하지 못한다)", async () => {
    const { calls, createKms } = fakeKms();
    const result = createFieldCipherFromEnv("worker", { env: { FIELD_ENCRYPTION_KMS_KEY_ID: "alias/test-key" }, createKms });
    if (!result.ok) throw new Error("KMS 방식이 골라져야 합니다");
    await expect(result.cipher.encrypt("address", "주소")).rejects.toThrow("worker는 purpose=address");
    expect(calls).toEqual([]);
  });

  it("기본 KMS 클라이언트(awsKms)는 SDK에 KeyId=환경변수 값, EncryptionContext={ purpose }로 보낸다", async () => {
    const env = { NODE_ENV: "production", FIELD_ENCRYPTION_KMS_KEY_ID: "alias/test-key", AWS_REGION: "ap-northeast-2" };
    const result = createFieldCipherFromEnv("api", { env });
    if (!result.ok) throw new Error("KMS 방식이 골라져야 합니다");
    const enc = await result.cipher.encrypt("address", "서울");
    await expect(result.cipher.decrypt("address", enc)).resolves.toBe("서울");
    expect(sent.map(({ name, input, region }) => ({ name, keyId: input.KeyId, context: input.EncryptionContext, region }))).toEqual([
      { name: "Encrypt", keyId: "alias/test-key", context: { purpose: "address" }, region: "ap-northeast-2" },
      { name: "Decrypt", keyId: undefined, context: { purpose: "address" }, region: "ap-northeast-2" },
    ]);
  });

  it("AWS_REGION이 비어 있으면 리전을 넘기지 않는다(SDK 기본 자격 증명·리전)", async () => {
    await awsKms(undefined).encrypt({ keyId: "k", plaintext: Buffer.from("x"), context: { purpose: "phone" } });
    const result = createFieldCipherFromEnv("api", { env: { FIELD_ENCRYPTION_KMS_KEY_ID: "k", AWS_REGION: "" } });
    if (!result.ok) throw new Error("KMS 방식이 골라져야 합니다");
    await result.cipher.encrypt("phone", "x");
    expect(sent.map((s) => s.region)).toEqual([undefined, undefined]);
  });
});

import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFieldCipher, FieldCipherError, type KmsLike } from "./field-cipher.js";

const key = randomBytes(32);

describe("로컬 대체 암호화", () => {
  const api = createFieldCipher({ kind: "local", service: "api", key });

  it("평문이 암호문에 드러나지 않고 같은 purpose로 되돌릴 수 있다", async () => {
    const enc = await api.encrypt("phone", "010-1234-5678");
    expect(enc).not.toContain("010-1234-5678");
    expect(enc.startsWith("local:v1:")).toBe(true);
    await expect(api.decrypt("phone", enc)).resolves.toBe("010-1234-5678");
  });

  it("같은 값도 매번 다른 암호문이 된다", async () => {
    expect(await api.encrypt("phone", "a")).not.toBe(await api.encrypt("phone", "a"));
  });

  it("purpose가 다르면 복호화가 실패한다", async () => {
    const enc = await api.encrypt("phone", "010-1234-5678");
    await expect(api.decrypt("contact", enc)).rejects.toBeInstanceOf(FieldCipherError);
  });

  it("키가 다르면 복호화가 실패한다", async () => {
    const other = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
    await expect(other.decrypt("phone", await api.encrypt("phone", "x"))).rejects.toBeInstanceOf(FieldCipherError);
  });

  it("키 길이가 32바이트가 아니면 만들지 않는다", () => {
    expect(() => createFieldCipher({ kind: "local", service: "api", key: randomBytes(16) })).toThrow(FieldCipherError);
  });
});

describe("purpose별 허용 프로그램 (명세 7장 1)", () => {
  const api = createFieldCipher({ kind: "local", service: "api", key });
  const worker = createFieldCipher({ kind: "local", service: "worker", key });
  const dlq = createFieldCipher({ kind: "local", service: "dlq-handler", key });

  it("address는 API만 암호화하고 긴급 워커·DLQ 처리기는 복호화만 한다", async () => {
    const enc = await api.encrypt("address", "서울시 어딘가 1-2");
    await expect(worker.decrypt("address", enc)).resolves.toBe("서울시 어딘가 1-2");
    await expect(dlq.decrypt("address", enc)).resolves.toBe("서울시 어딘가 1-2");
    await expect(worker.encrypt("address", "x")).rejects.toBeInstanceOf(FieldCipherError);
    await expect(dlq.encrypt("address", "x")).rejects.toBeInstanceOf(FieldCipherError);
  });

  it("emergency_call은 셋 다 암호화하고 API만 복호화한다", async () => {
    const enc = await worker.encrypt("emergency_call", "{}");
    await expect(dlq.encrypt("emergency_call", "{}")).resolves.toBeTypeOf("string");
    await expect(api.decrypt("emergency_call", enc)).resolves.toBe("{}");
    await expect(worker.decrypt("emergency_call", enc)).rejects.toBeInstanceOf(FieldCipherError);
    await expect(dlq.decrypt("emergency_call", enc)).rejects.toBeInstanceOf(FieldCipherError);
  });
});

describe("KMS 암호화", () => {
  function fakeKms() {
    const calls: { op: string; context: Record<string, string>; keyId?: string }[] = [];
    const kms: KmsLike = {
      async encrypt({ keyId, plaintext, context }) {
        calls.push({ op: "encrypt", context, keyId });
        return Buffer.concat([Buffer.from(`${context.purpose}|`), Buffer.from(plaintext).reverse()]);
      },
      async decrypt({ ciphertext, context }) {
        calls.push({ op: "decrypt", context });
        const text = Buffer.from(ciphertext).toString("latin1");
        const sep = text.indexOf("|");
        if (text.slice(0, sep) !== context.purpose) throw new Error("InvalidCiphertextException");
        return Buffer.from(ciphertext).subarray(sep + 1).reverse();
      },
    };
    return { kms, calls };
  }

  it("값마다 KMS에 요청하고 encryption context에 purpose를 붙인다", async () => {
    const { kms, calls } = fakeKms();
    const cipher = createFieldCipher({ kind: "kms", service: "api", keyId: "alias/ai-care-service", kms });
    const enc = await cipher.encrypt("health", "당뇨");
    expect(enc.startsWith("kms:v1:")).toBe(true);
    await expect(cipher.decrypt("health", enc)).resolves.toBe("당뇨");
    expect(calls).toEqual([
      { op: "encrypt", context: { purpose: "health" }, keyId: "alias/ai-care-service" },
      { op: "decrypt", context: { purpose: "health" } },
    ]);
  });

  it("로컬 암호문은 KMS로 풀지 않는다", async () => {
    const { kms } = fakeKms();
    const cipher = createFieldCipher({ kind: "kms", service: "api", keyId: "k", kms });
    const local = await createFieldCipher({ kind: "local", service: "api", key }).encrypt("phone", "x");
    await expect(cipher.decrypt("phone", local)).rejects.toBeInstanceOf(FieldCipherError);
  });
});

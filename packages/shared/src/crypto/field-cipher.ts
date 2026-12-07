// `_enc` 컬럼 암호화 (명세 7장 1, 팀장 결정 12/3, 인프라 구성 3-0).
// - 운영: 값마다 KMS에 직접 요청하고, 컬럼 종류마다 encryption context `purpose`를 붙입니다.
// - 로컬·테스트: AWS 없이 같은 규칙으로 동작하는 대체 구현(AES-256-GCM, `purpose`를 AAD로 묶음)을 씁니다.
// 어느 쪽이든 `purpose`가 다르면 복호화가 실패합니다.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const FIELD_PURPOSES = ["address", "phone", "contact", "health", "email", "emergency_call"] as const;
export type FieldPurpose = (typeof FIELD_PURPOSES)[number];

/** 암호화를 부르는 프로그램. IAM 권한과 같은 구분입니다. */
export type CipherService = "api" | "worker" | "dlq-handler";

/**
 * `purpose`별로 암호화·복호화할 수 있는 프로그램 (명세 7장 1).
 * 명세가 정한 것은 `address`와 `emergency_call`뿐이고, 나머지는 막지 않습니다.
 * 실제로 막는 것은 IAM이고, 이 표는 코드에서 잘못 부른 것을 먼저 드러내기 위한 것입니다.
 */
export const PURPOSE_POLICY: Partial<Record<FieldPurpose, { encrypt: readonly CipherService[]; decrypt: readonly CipherService[] }>> = {
  address: { encrypt: ["api"], decrypt: ["api", "worker", "dlq-handler"] },
  emergency_call: { encrypt: ["api", "worker", "dlq-handler"], decrypt: ["api"] },
};

export interface FieldCipher {
  encrypt(purpose: FieldPurpose, plaintext: string): Promise<string>;
  decrypt(purpose: FieldPurpose, ciphertext: string): Promise<string>;
}

/** KMS에 보내는 요청만 담은 최소 인터페이스. 테스트에서는 가짜를 넣습니다. */
export interface KmsLike {
  encrypt(input: { keyId: string; plaintext: Uint8Array; context: Record<string, string> }): Promise<Uint8Array>;
  decrypt(input: { ciphertext: Uint8Array; context: Record<string, string> }): Promise<Uint8Array>;
}

export type FieldCipherOptions =
  | { kind: "kms"; service: CipherService; keyId: string; kms: KmsLike }
  | { kind: "local"; service: CipherService; /** 32바이트 키. 로컬·테스트 전용 */ key: Uint8Array };

export class FieldCipherError extends Error {
  override readonly name = "FieldCipherError";
}

const LOCAL_PREFIX = "local:v1:";
const KMS_PREFIX = "kms:v1:";

function assertAllowed(service: CipherService, purpose: FieldPurpose, op: "encrypt" | "decrypt"): void {
  if (!FIELD_PURPOSES.includes(purpose)) throw new FieldCipherError(`알 수 없는 purpose: ${String(purpose)}`);
  const rule = PURPOSE_POLICY[purpose];
  if (rule && !rule[op].includes(service)) {
    throw new FieldCipherError(`${service}는 purpose=${purpose} 값을 ${op === "encrypt" ? "암호화" : "복호화"}할 수 없습니다.`);
  }
}

function context(purpose: FieldPurpose): Record<string, string> {
  return { purpose };
}

export function createFieldCipher(options: FieldCipherOptions): FieldCipher {
  if (options.kind === "local") {
    if (process.env.NODE_ENV === "production") {
      throw new FieldCipherError("운영에서는 로컬 대체 암호화를 쓸 수 없습니다.");
    }
    if (options.key.length !== 32) throw new FieldCipherError("로컬 대체 암호화 키는 32바이트여야 합니다.");
    return localCipher(options.service, Buffer.from(options.key));
  }
  return kmsCipher(options.service, options.keyId, options.kms);
}

function localCipher(service: CipherService, key: Buffer): FieldCipher {
  return {
    async encrypt(purpose, plaintext) {
      assertAllowed(service, purpose, "encrypt");
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(Buffer.from(`purpose=${purpose}`));
      const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
      return LOCAL_PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
    },
    async decrypt(purpose, ciphertext) {
      assertAllowed(service, purpose, "decrypt");
      if (!ciphertext.startsWith(LOCAL_PREFIX)) throw new FieldCipherError("로컬 대체 암호문이 아닙니다.");
      const raw = Buffer.from(ciphertext.slice(LOCAL_PREFIX.length), "base64");
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
        decipher.setAAD(Buffer.from(`purpose=${purpose}`));
        decipher.setAuthTag(raw.subarray(12, 28));
        return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
      } catch {
        // 원인(키·purpose 불일치, 변조)은 구분해 알리지 않습니다.
        throw new FieldCipherError("복호화하지 못했습니다.");
      }
    },
  };
}

function kmsCipher(service: CipherService, keyId: string, kms: KmsLike): FieldCipher {
  return {
    async encrypt(purpose, plaintext) {
      assertAllowed(service, purpose, "encrypt");
      const blob = await kms.encrypt({ keyId, plaintext: Buffer.from(plaintext, "utf8"), context: context(purpose) });
      return KMS_PREFIX + Buffer.from(blob).toString("base64");
    },
    async decrypt(purpose, ciphertext) {
      assertAllowed(service, purpose, "decrypt");
      if (!ciphertext.startsWith(KMS_PREFIX)) throw new FieldCipherError("KMS 암호문이 아닙니다.");
      const blob = Buffer.from(ciphertext.slice(KMS_PREFIX.length), "base64");
      const plain = await kms.decrypt({ ciphertext: blob, context: context(purpose) });
      return Buffer.from(plain).toString("utf8");
    },
  };
}

/** AWS SDK로 만든 `KmsLike`. SDK는 처음 부를 때 읽습니다. */
export function awsKms(region?: string): KmsLike {
  type Sdk = typeof import("@aws-sdk/client-kms");
  let loaded: Promise<{ sdk: Sdk; client: InstanceType<Sdk["KMSClient"]> }> | undefined;
  const load = () =>
    (loaded ??= import("@aws-sdk/client-kms").then((sdk) => ({ sdk, client: new sdk.KMSClient(region ? { region } : {}) })));
  return {
    async encrypt({ keyId, plaintext, context: ctx }) {
      const { sdk, client } = await load();
      const out = await client.send(new sdk.EncryptCommand({ KeyId: keyId, Plaintext: plaintext, EncryptionContext: ctx }));
      if (!out.CiphertextBlob) throw new FieldCipherError("KMS가 암호문을 돌려주지 않았습니다.");
      return out.CiphertextBlob;
    },
    async decrypt({ ciphertext, context: ctx }) {
      const { sdk, client } = await load();
      const out = await client.send(new sdk.DecryptCommand({ CiphertextBlob: ciphertext, EncryptionContext: ctx }));
      if (!out.Plaintext) throw new FieldCipherError("KMS가 평문을 돌려주지 않았습니다.");
      return out.Plaintext;
    },
  };
}

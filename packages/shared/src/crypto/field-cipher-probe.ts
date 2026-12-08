import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import { FIELD_ENCRYPTION_KMS_KEY_ID_ENV, type CipherService, type FieldCipherFromEnv } from "./field-cipher.js";

// KMS 시작 자가 점검 (PR #359 검토). 키 별칭 오타·리전 누락·IAM·키 정책 문제가 첫 실제 119 접수에서 처음 드러나지 않도록,
// 서버가 켜질 때 KMS 방식이면 허용된 purpose로 한 번 암호화해 봅니다. 로컬 키 방식에서는 아무것도 하지 않습니다.
// 실패해도 서버는 멈추지 않고 경고 로그와 운영 알림(`CONFIG_INVALID`)만 남깁니다(멈출지는 결정 필요, PR 본문).

const PROBE_TEXT = "probe";

export type FieldCipherProbeResult = { status: "SKIPPED" } | { status: "OK" } | { status: "FAILED"; errType: string };

export interface ProbeFieldCipherOptions {
  service: CipherService;
  fieldCipher: FieldCipherFromEnv;
  logger: Logger;
  sendOpsAlert: SendOpsAlert;
  now?: () => Date;
}

/** 오류 종류 이름만 꺼냅니다. 문구에는 키 ARN·계정 ID가 들어 있을 수 있어 쓰지 않습니다. */
function errTypeOf(error: unknown): string {
  const name = error instanceof Error ? error.name : "";
  return /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name) ? name : "UnknownError";
}

/**
 * - 모든 서비스: `emergency_call` 암호화 1회(api·worker·dlq-handler 모두 허용된 purpose).
 * - api: `address` 암호화·복호화 왕복도 확인합니다(대상자 API가 쓰는 길).
 * 던지지 않습니다.
 */
export async function probeFieldCipher(options: ProbeFieldCipherOptions): Promise<FieldCipherProbeResult> {
  const { service, fieldCipher, logger } = options;
  if (!fieldCipher.ok || fieldCipher.kind !== "kms") return { status: "SKIPPED" };
  const { cipher } = fieldCipher;
  try {
    await cipher.encrypt("emergency_call", PROBE_TEXT);
    if (service === "api") {
      const enc = await cipher.encrypt("address", PROBE_TEXT);
      if ((await cipher.decrypt("address", enc)) !== PROBE_TEXT) {
        const error = new Error();
        error.name = "RoundTripMismatch";
        throw error;
      }
    }
  } catch (error) {
    const errType = errTypeOf(error);
    logger.error("KMS 시작 점검 실패. 119 접수 기록·대상자 개인정보 암호화가 실패할 수 있음", { key: FIELD_ENCRYPTION_KMS_KEY_ID_ENV, errType });
    const day = (options.now ?? (() => new Date()))().toISOString().slice(0, 10);
    try {
      await options.sendOpsAlert({ kind: "CONFIG_INVALID", reason: "FIELD_KMS_PROBE_FAILED", discriminator: `kms-probe:${service}:${day}` });
    } catch {
      // 운영 알림 함수는 던지지 않지만, 점검이 서버를 멈추지 않도록 한 번 더 막습니다.
    }
    return { status: "FAILED", errType };
  }
  logger.info("KMS 시작 점검 성공", { key: FIELD_ENCRYPTION_KMS_KEY_ID_ENV, checks: service === "api" ? "emergency_call,address" : "emergency_call" });
  return { status: "OK" };
}

import { createHash, randomInt } from "node:crypto";
import { GUARDIAN_INVITE_CODE_ALPHABET, GUARDIAN_INVITE_CODE_LENGTH, normalizeGuardianInviteCode, type GuardianInviteStatus } from "@ai-care/contracts";
import { appErrorOf } from "@ai-care/shared";

// 보호자 초대 코드의 생성·해시·상태 (명세 02 F-RCP-04·F-AUTH-03, 부록 B 340번, 이슈 #119).
// - 코드는 무작위 12자이고 관리자가 보호자에게 직접 전달합니다. DB(`guardian_invites.code_hash`)에는 SHA-256 해시만 둡니다.
// - 원문은 발급 응답에만 있고, 로그·감사 로그에는 코드도 해시도 남기지 않습니다.

/** 새 초대 코드(`-` 없는 12자) */
export function generateGuardianInviteCode(): string {
  return Array.from({ length: GUARDIAN_INVITE_CODE_LENGTH }, () => GUARDIAN_INVITE_CODE_ALPHABET[randomInt(GUARDIAN_INVITE_CODE_ALPHABET.length)]).join("");
}

/** DB에 두는 값. 빈칸·`-`·소문자는 정리한 뒤 해시합니다. */
export function hashGuardianInviteCode(code: string): string {
  return createHash("sha256").update(normalizeGuardianInviteCode(code)).digest("hex");
}

export interface InviteTimes {
  usedAt: Date | null;
  cancelledAt: Date | null;
  expiresAt: Date;
}

/** 코드의 상태. 사용됨 → 취소됨 → 만료 순서로 봅니다. `expiresAt`과 같은 시각이면 만료입니다. */
export function guardianInviteStatusOf(invite: InviteTimes, now: Date): GuardianInviteStatus {
  if (invite.usedAt !== null) {
    return "USED";
  }
  if (invite.cancelledAt !== null) {
    return "CANCELLED";
  }
  return invite.expiresAt.getTime() <= now.getTime() ? "EXPIRED" : "PENDING";
}

/**
 * 가입에 쓸 수 없는 코드면 409를 던집니다. 쓴 코드는 `REGISTRATION_CODE_USED`, 만료·취소·없는 코드(`null`)는 `REGISTRATION_CODE_EXPIRED`입니다.
 * 없는 코드를 따로 알려 주지 않습니다(부록 B 340번 ②).
 */
export function assertGuardianInviteUsable<T extends InviteTimes>(invite: T | null, now: Date): asserts invite is T {
  const status = invite ? guardianInviteStatusOf(invite, now) : "EXPIRED";
  if (status === "USED") {
    throw appErrorOf("REGISTRATION_CODE_USED");
  }
  if (status !== "PENDING") {
    throw appErrorOf("REGISTRATION_CODE_EXPIRED");
  }
}

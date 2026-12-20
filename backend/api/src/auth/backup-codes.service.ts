import { BACKUP_CODE_COUNT, createAuditLog, generateBackupCode, hashBackupCode, type DetectionConfig, type Logger, type SendOpsAlert } from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as repo from "./backup-codes.repository.js";

// 관리자 1회용 백업 코드 (명세 02 F-AUTH-12, 이슈 #172 — 보안 확인 전, 회의1202 29번).
//
// - 발급(`issueBackupCodes`): 운영 스크립트(`src/db/issue-backup-codes.ts`)만 부릅니다. 발급 화면은 `P2`라 두지 않습니다.
// - 확인(`verifyBackupCode`): `POST /auth/sessions/challenges/{challengeId}`가 `backupCode`를 받았을 때 부를 함수입니다.
//   그 경로와 `challengeId` 응답, `AD-002` 화면은 관리자 인증번호(#164)가 만듭니다. 이 PR은 경로를 만들지 않고,
//   토큰 발급도 경로 쪽(#164)에 둡니다. 이 함수가 `OK`를 돌려주면 그 계정으로 토큰을 주면 됩니다.
// - 시도 제한은 메일 인증번호와 같은 `login_challenges` 행의 `attempt_count`를 함께 씁니다(F-AUTH-12 3번 "메일 인증번호와 같습니다").
// - 코드 원문은 로그·감사 로그·운영 알림에 넣지 않습니다. 감사 로그와 알림에는 계정 번호와 개수만 싣습니다.

export interface BackupCodeDeps {
  db: NodePgDatabase<typeof schema>;
}

export type IssueBackupCodesResult =
  /** `codes`는 이번에 한 번만 보여 줄 원문입니다. 저장하거나 로그에 남기지 않습니다. */
  | { status: "ISSUED"; codes: string[]; batchNo: number; revokedCount: number }
  /** 활성 관리자가 아닌 계정(없음·다른 역할·정지·삭제) */
  | { status: "NOT_ADMIN" };

/**
 * 관리자 한 명에게 백업 코드 10개를 새로 발급합니다. 남아 있던 이전 코드는 같은 트랜잭션에서 모두 폐기합니다(F-AUTH-12 1번).
 * 발급은 감사 로그 `BACKUP_CODE_ISSUED`(보안 이벤트)로 남깁니다(F-OPS-05 표 "백업 코드 발급·사용"). 주체는 운영 스크립트라 `SYSTEM`입니다.
 */
export async function issueBackupCodes(deps: BackupCodeDeps, userId: string, traceId?: string | null): Promise<IssueBackupCodesResult> {
  return deps.db.transaction(async (tx) => {
    await repo.lockUser(tx, userId);
    if (!(await repo.findActiveAdmin(tx, userId))) return { status: "NOT_ADMIN" } as const;

    const revokedCount = await repo.revokeActiveCodes(tx, userId);
    const batchNo = await repo.nextBatchNo(tx, userId);
    const codes = new Set<string>();
    while (codes.size < BACKUP_CODE_COUNT) codes.add(generateBackupCode());
    const list = [...codes];
    await repo.insertCodes(
      tx,
      userId,
      batchNo,
      list.map((code) => hashBackupCode(userId, code) as string),
    );
    await createAuditLog({ store: createAuditStore(tx) }).record({
      action: "BACKUP_CODE_ISSUED",
      actor: { type: "SYSTEM" },
      targetId: userId,
      result: "SUCCESS",
      detail: { securityEvent: true, batchNo, issuedCount: list.length, revokedCount },
      traceId: traceId ?? null,
    });
    return { status: "ISSUED", codes: list, batchNo, revokedCount } as const;
  });
}

export interface VerifyBackupCodeDeps extends BackupCodeDeps {
  config: Pick<DetectionConfig, "auth">;
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
}

export interface VerifyBackupCodeInput {
  challengeId: string;
  backupCode: string;
  traceId: string;
}

export type VerifyBackupCodeResult =
  /** 맞음. 경로는 `userId`로 토큰을 주고, `remainingCodes`(남은 코드 개수)를 화면에 보여 줍니다(F-AUTH-12 5번). */
  | { status: "OK"; userId: string; remainingCodes: number }
  /** 틀림 → 401 `AUTH_CODE_INVALID`. 응답 `details`에 `remainingAttempts`·`expiresAt`(06장 2-1, 부록 B 222번) */
  | { status: "INVALID"; errorCode: "AUTH_CODE_INVALID"; remainingAttempts: number; expiresAt: Date }
  /**
   * 더 시도할 수 없음 → 401 `AUTH_CODE_EXPIRED`, 화면은 `AD-001`부터(F-AUTH-12 3번).
   * 요청이 없음·만료·이미 씀·틀린 횟수를 다 씀, 또는 계정이 더는 활성 관리자가 아님.
   */
  | { status: "EXPIRED"; errorCode: "AUTH_CODE_EXPIRED" };

const EXPIRED = { status: "EXPIRED", errorCode: "AUTH_CODE_EXPIRED" } as const;

/**
 * 인증번호 요청(`challengeId`)에 메일 인증번호 대신 백업 코드로 답합니다.
 * 맞으면 코드와 요청을 한 트랜잭션에서 쓴 것으로 표시하고 감사 로그 `BACKUP_CODE_USED`(보안 이벤트)를 남긴 뒤,
 * 커밋한 다음 운영 알림 `BACKUP_CODE_LOGIN`(계정 번호만)을 보냅니다. 알림은 기다리지 않습니다(실패해도 로그인은 그대로).
 */
export async function verifyBackupCode(deps: VerifyBackupCodeDeps, input: VerifyBackupCodeInput): Promise<VerifyBackupCodeResult> {
  const maxAttempts = deps.config.auth.admin_code_max_attempts;
  const result = await deps.db.transaction(async (tx): Promise<VerifyBackupCodeResult> => {
    const challenge = await repo.lockChallenge(tx, input.challengeId);
    if (!challenge || challenge.isExpired || challenge.isConsumed || challenge.attemptCount >= maxAttempts) return EXPIRED;
    if (!(await repo.findActiveAdmin(tx, challenge.userId))) return EXPIRED;

    const codeHash = hashBackupCode(challenge.userId, input.backupCode);
    const used = codeHash === null ? null : await repo.useCode(tx, challenge.userId, codeHash);
    if (used === null) {
      const attempts = await repo.addChallengeAttempt(tx, input.challengeId);
      return { status: "INVALID", errorCode: "AUTH_CODE_INVALID", remainingAttempts: Math.max(maxAttempts - attempts, 0), expiresAt: challenge.expiresAt };
    }

    await repo.consumeChallenge(tx, input.challengeId);
    const remainingCodes = await repo.countRemainingCodes(tx, challenge.userId);
    await createAuditLog({ store: createAuditStore(tx) }).record({
      action: "BACKUP_CODE_USED",
      actor: { type: "USER", id: challenge.userId },
      targetId: challenge.userId,
      result: "SUCCESS",
      detail: { securityEvent: true, challengeId: input.challengeId, batchNo: used.batchNo, remainingCodes },
      traceId: input.traceId,
    });
    return { status: "OK", userId: challenge.userId, remainingCodes };
  });

  if (result.status === "OK") {
    void deps
      .sendOpsAlert({
        kind: "BACKUP_CODE_LOGIN",
        subjectId: result.userId,
        reason: "BACKUP_CODE_USED",
        discriminator: input.challengeId,
        traceId: input.traceId,
      })
      .catch(() => deps.logger.warn("백업 코드 로그인 운영 알림 처리에 실패함", { userId: result.userId, traceId: input.traceId }));
  }
  return result;
}

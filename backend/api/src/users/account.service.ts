import { randomInt } from "node:crypto";
import type { UserAccountActionRequest, UserAccountActionResponse } from "@ai-care/contracts";
import { appErrorOf, createAuditLog, hashPassword, notFound, type Logger } from "@ai-care/shared";
import { createAuditStore, schema } from "@ai-care/shared/db";
import { and, eq, isNull } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { hasAlertAssignment } from "../auth/auth.repository.js";
import { revokeUserRefreshTokens } from "../auth/refresh-tokens.js";

// 관리자의 계정 관리 `PATCH /users/{userId}` (명세 02 F-AUTH-09, 이슈 #163).
// 한 트랜잭션에서 행 잠금 → 상태 확인 → 조건부 업데이트 → 갱신 토큰 폐기 → 감사 로그를 합니다.
// 임시 비밀번호는 응답에만 한 번 실리고, DB에는 해시만, 로그·감사 로그 `detail`에는 넣지 않습니다.

const { users } = schema;

/** 사람이 불러 주기 쉬운 임시 비밀번호의 글자(헷갈리는 0·O·1·I·l 제외). 비밀번호 규칙(영문+숫자 8자 이상)을 지키도록 둘 다 포함시킵니다. */
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const DIGITS = "23456789";
const TEMP_PASSWORD_LENGTH = 12;

/** 영문과 숫자를 모두 포함하는 임시 비밀번호. 무작위 값은 `crypto.randomInt`로 뽑습니다. */
export function generateTemporaryPassword(): string {
  const all = LETTERS + DIGITS;
  const chars = [LETTERS[randomInt(LETTERS.length)] as string, DIGITS[randomInt(DIGITS.length)] as string];
  while (chars.length < TEMP_PASSWORD_LENGTH) {
    chars.push(all[randomInt(all.length)] as string);
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j] as string, chars[i] as string];
  }
  return chars.join("");
}

export interface AccountDeps {
  db: NodePgDatabase<typeof schema>;
  logger: Logger;
}

export function createAccountService({ db }: AccountDeps) {
  return {
    /**
     * - 404 `RESOURCE_NOT_FOUND`: 없거나 삭제된 계정.
     * - 403 `AUTH_ROLE_FORBIDDEN`: 소속 기관이 있는 관리자가 다른 기관 계정을 다루려 함(`GET /users`와 같은 범위).
     * - 409 `USER_STATUS_CONFLICT`(`details.status`): 상태가 맞지 않음(`SUSPEND`는 `ACTIVE`만, `RESUME`은 `SUSPENDED`만, `RESET_PASSWORD`는 `ACTIVE`만), 자기 자신 정지·초기화.
     * - 409 `USER_HAS_ALERT_ASSIGNMENT`: 1·2차로 배정된 계정의 정지.
     */
    async act(adminUserId: string, userId: string, body: UserAccountActionRequest, traceId: string): Promise<UserAccountActionResponse> {
      // 해시 계산은 트랜잭션 밖에서 합니다(행 잠금을 오래 쥐지 않으려고).
      const temporaryPassword = body.action === "RESET_PASSWORD" ? generateTemporaryPassword() : null;
      const passwordHash = temporaryPassword ? await hashPassword(temporaryPassword) : null;

      return db.transaction(async (tx) => {
        const [target] = await tx
          .select({ id: users.id, role: users.role, status: users.status, agencyId: users.agencyId })
          .from(users)
          .where(and(eq(users.id, userId), isNull(users.deletedAt)))
          .for("update")
          .limit(1);
        if (!target) {
          throw notFound();
        }
        const [admin] = await tx.select({ agencyId: users.agencyId }).from(users).where(eq(users.id, adminUserId)).limit(1);
        if (admin?.agencyId && target.agencyId !== admin.agencyId) {
          throw appErrorOf("AUTH_ROLE_FORBIDDEN");
        }
        const audit = createAuditLog({ store: createAuditStore(tx) });
        const actor = { type: "USER", id: adminUserId } as const;

        if (body.action === "RESET_PASSWORD" && passwordHash) {
          // 관리자 웹에는 새 비밀번호를 정하는 화면이 없어, 본인을 초기화하면 임시 비밀번호를 잃을 때 복구할 수 없습니다.
          if (userId === adminUserId) {
            throw appErrorOf("USER_STATUS_CONFLICT", { status: target.status });
          }
          if (target.status !== "ACTIVE") {
            throw appErrorOf("USER_STATUS_CONFLICT", { status: target.status });
          }
          await tx
            .update(users)
            .set({ passwordHash, mustChangePassword: true, failedLoginCount: 0, lockedUntil: null })
            .where(and(eq(users.id, userId), eq(users.status, "ACTIVE")));
          await revokeUserRefreshTokens(tx, userId);
          await audit.record({ action: "PASSWORD_RESET", actor, targetId: userId, result: "SUCCESS", detail: { targetRole: target.role }, traceId });
          return { id: userId, status: "ACTIVE", mustChangePassword: true, temporaryPassword };
        }

        if (body.action === "SUSPEND") {
          if (userId === adminUserId) {
            throw appErrorOf("USER_STATUS_CONFLICT", { status: target.status });
          }
          if (target.status !== "ACTIVE") {
            throw appErrorOf("USER_STATUS_CONFLICT", { status: target.status });
          }
          if (await hasAlertAssignment(tx, userId)) {
            throw appErrorOf("USER_HAS_ALERT_ASSIGNMENT");
          }
          const changed = await tx
            .update(users)
            .set({ status: "SUSPENDED" })
            .where(and(eq(users.id, userId), eq(users.status, "ACTIVE")))
            .returning({ id: users.id, mustChangePassword: users.mustChangePassword });
          if (changed.length === 0) {
            throw appErrorOf("USER_STATUS_CONFLICT", { status: target.status });
          }
          await revokeUserRefreshTokens(tx, userId);
          await audit.record({ action: "ACCOUNT_SUSPENDED", actor, targetId: userId, result: "SUCCESS", detail: { targetRole: target.role }, traceId });
          return { id: userId, status: "SUSPENDED", mustChangePassword: changed[0]?.mustChangePassword ?? false, temporaryPassword: null };
        }

        // RESUME
        if (target.status !== "SUSPENDED") {
          throw appErrorOf("USER_STATUS_CONFLICT", { status: target.status });
        }
        const resumed = await tx
          .update(users)
          .set({ status: "ACTIVE", failedLoginCount: 0, lockedUntil: null })
          .where(and(eq(users.id, userId), eq(users.status, "SUSPENDED")))
          .returning({ mustChangePassword: users.mustChangePassword });
        if (resumed.length === 0) {
          throw appErrorOf("USER_STATUS_CONFLICT", { status: target.status });
        }
        await audit.record({ action: "ACCOUNT_RESUMED", actor, targetId: userId, result: "SUCCESS", detail: { targetRole: target.role }, traceId });
        return { id: userId, status: "ACTIVE", mustChangePassword: resumed[0]?.mustChangePassword ?? false, temporaryPassword: null };
      });
    },
  };
}

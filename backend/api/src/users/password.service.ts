import type { PasswordChangeResponse } from "@ai-care/contracts";
import { appErrorOf, hashPassword, hashRefreshToken, validationFailed, verifyPassword } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { and, eq, inArray, isNull, not, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

// 내 비밀번호 변경 `PATCH /users/me` (명세 02 F-AUTH-09, 05장 `CM-011`, 이슈 #163).
// 지금 비밀번호(임시 비밀번호 포함)를 확인하고, 같은 값은 받지 않고, 해시로 바꾸며 `must_change_password`를 끕니다.
// 다른 기기의 갱신 토큰은 같은 트랜잭션에서 폐기하고, 이 기기의 세션(`keepRefreshToken`이 가리키는 묶음)은 남깁니다. 값은 로그·감사 로그에 넣지 않습니다.

const { users, refreshTokens } = schema;

export function createPasswordService(db: NodePgDatabase<typeof schema>) {
  return {
    /**
     * - 401 `AUTH_INVALID_CREDENTIALS`: 지금 비밀번호가 틀림.
     * - 400 `VALIDATION_FAILED`(`newPassword`/`same_as_current`): 새 비밀번호가 지금 비밀번호와 같음.
     */
    async change(
      userId: string,
      body: { currentPassword: string; newPassword: string },
      keepRefreshToken: string | null,
    ): Promise<PasswordChangeResponse> {
      const [user] = await db.select({ passwordHash: users.passwordHash }).from(users).where(and(eq(users.id, userId), isNull(users.deletedAt))).limit(1);
      if (!user || !(await verifyPassword(body.currentPassword, user.passwordHash))) {
        throw appErrorOf("AUTH_INVALID_CREDENTIALS");
      }
      if (body.newPassword === body.currentPassword) {
        throw validationFailed([{ field: "newPassword", reason: "same_as_current" }]);
      }
      const passwordHash = await hashPassword(body.newPassword);
      await db.transaction(async (tx) => {
        // 조건부 업데이트: 읽은 뒤 다른 곳에서 비밀번호가 바뀌었으면 0행이라 적용하지 않습니다.
        const changed = await tx
          .update(users)
          .set({ passwordHash, mustChangePassword: false, failedLoginCount: 0, lockedUntil: null })
          .where(and(eq(users.id, userId), eq(users.passwordHash, user.passwordHash)))
          .returning({ id: users.id });
        if (changed.length === 0) {
          throw appErrorOf("AUTH_INVALID_CREDENTIALS");
        }
        const keep = keepRefreshToken
          ? tx
              .select({ sessionId: refreshTokens.sessionId })
              .from(refreshTokens)
              .where(and(eq(refreshTokens.userId, userId), eq(refreshTokens.tokenHash, hashRefreshToken(keepRefreshToken))))
          : null;
        await tx
          .update(refreshTokens)
          .set({ revokedAt: sql`now()` })
          .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt), keep ? not(inArray(refreshTokens.sessionId, keep)) : undefined));
      });
      return { mustChangePassword: false };
    },
  };
}

import type { GuardianSignupRequest, GuardianSignupResponse } from "@ai-care/contracts";
import { appErrorOf, createAuditLog, hashPassword, type FieldCipher, type Logger } from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { isLoginIdTaken } from "../users/signup.repository.js";
import * as repo from "./guardians.repository.js";
import { assertGuardianInviteUsable, hashGuardianInviteCode } from "./invite-code.js";

// 보호자 가입 `POST /users`(`role: GUARDIAN`, 인증 없음 + 초대 코드, 명세 02 F-AUTH-03, 이슈 #119).
// 유효한 초대 코드가 있어야만 계정이 생깁니다. 코드가 묶인 대상자와 바로 연결되고, 승인 없이 `ACTIVE`입니다.
// 로그·감사 로그에는 초대 코드(원문·해시)·이름·전화번호·로그인 ID를 남기지 않습니다.

export interface GuardianSignupDeps {
  db: NodePgDatabase<typeof schema>;
  /** `_enc` 컬럼 암호화(전화번호) */
  cipher: FieldCipher;
  logger: Logger;
}

export function createGuardianSignupService(deps: GuardianSignupDeps) {
  const { db, cipher, logger } = deps;

  /** 지금 쓸 수 있는 코드를 찾습니다. 아니면 409를 던집니다. */
  async function usableInvite(codeHash: string) {
    const invite = await repo.findInviteByHash(db, codeHash);
    assertGuardianInviteUsable(invite, invite ? new Date(invite.now) : new Date());
    return invite;
  }

  return {
    /**
     * 201 `{ id, status: "ACTIVE" }`.
     * - 409 `REGISTRATION_CODE_USED`(쓴 코드), `REGISTRATION_CODE_EXPIRED`(만료·취소·없는 코드).
     * - 409 `USER_LOGIN_ID_TAKEN`: 이미 있는 로그인 ID. 이때 코드는 쓰이지 않아 다른 ID로 다시 가입할 수 있습니다.
     * 코드를 먼저 확인해, 코드가 없는 사람은 어떤 로그인 ID가 있는지 알 수 없고 비밀번호 해시 계산도 시키지 못합니다.
     */
    async signup(body: GuardianSignupRequest, traceId: string): Promise<GuardianSignupResponse> {
      const codeHash = hashGuardianInviteCode(body.inviteCode);
      const invite = await usableInvite(codeHash);
      const [passwordHash, phoneEnc] = await Promise.all([hashPassword(body.password), cipher.encrypt("phone", body.phone)]);

      const userId = await db.transaction(async (tx) => {
        let user: { id: string };
        try {
          user = await repo.insertGuardianUser(tx, { loginId: body.loginId, passwordHash, name: body.name, phoneEnc, termsVersion: body.termsVersion });
        } catch (error) {
          throw isLoginIdTaken(error) ? appErrorOf("USER_LOGIN_ID_TAKEN") : error;
        }
        if (!(await repo.consumeInvite(tx, invite.id, user.id))) {
          // 확인한 뒤에 다른 가입이 먼저 썼거나 취소·만료됨. 던지면 계정도 되돌아갑니다.
          const latest = await repo.findInvite(tx, invite.id);
          throw appErrorOf(latest?.usedAt ? "REGISTRATION_CODE_USED" : "REGISTRATION_CODE_EXPIRED");
        }
        const guardian = await repo.insertGuardian(tx, { recipientId: invite.recipientId, userId: user.id, relationship: body.relationship });
        await createAuditLog({ store: createAuditStore(tx) }).record({
          action: "GUARDIAN_LINKED",
          actor: { type: "USER", id: user.id },
          targetId: invite.recipientId,
          result: "SUCCESS",
          detail: { guardianId: guardian.id, guardianUserId: user.id, inviteId: invite.id },
          traceId,
        });
        return user.id;
      });
      logger.info("보호자가 초대 코드로 가입함", { traceId, userId, inviteId: invite.id });
      return { id: userId, status: "ACTIVE" };
    },
  };
}

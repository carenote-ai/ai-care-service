import type { GuardianLinkRequest, GuardianLinkResponse } from "@ai-care/contracts";
import { appErrorOf, createAuditLog, type Logger } from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as repo from "./guardians.repository.js";
import { assertGuardianInviteUsable, hashGuardianInviteCode } from "./invite-code.js";

// 로그인한 보호자의 추가 연결 `POST /guardians` (명세 02 F-AUTH-03, 5장 `GD-040`, 부록 B 364번 `[제안]`, 이슈 #1002).
// 흐름은 보호자 가입(`guardian-signup.service.ts`)과 같고, 계정을 만드는 대신 로그인한 보호자를 연결합니다.
// 로그·감사 로그에는 초대 코드(원문·해시)·이름·전화번호를 남기지 않습니다. 응답에 대상자 이름·주소를 싣지 않습니다.

export interface GuardianLinkDeps {
  db: NodePgDatabase<typeof schema>;
  logger: Logger;
}

export function createGuardianLinkService(deps: GuardianLinkDeps) {
  const { db, logger } = deps;

  return {
    /**
     * 201 `{ id(새 연결), recipientId }`.
     * - 409 `REGISTRATION_CODE_USED`(쓴 코드), `REGISTRATION_CODE_EXPIRED`(만료·취소·없는 코드).
     * - 409 `GUARDIAN_ALREADY_LINKED`: 이 보호자가 코드의 대상자와 이미 연결 중. 코드는 쓰이지 않아 다른 보호자에게 줄 수 있습니다.
     * 코드를 먼저 확인해, 쓸 수 있는 코드가 없는 사람은 어느 대상자와 연결돼 있는지 알 수 없습니다.
     */
    async link(guardianUserId: string, body: GuardianLinkRequest, traceId: string): Promise<GuardianLinkResponse> {
      const invite = await repo.findInviteByHash(db, hashGuardianInviteCode(body.inviteCode));
      assertGuardianInviteUsable(invite, invite ? new Date(invite.now) : new Date());

      const guardianId = await db.transaction(async (tx) => {
        // 같은 보호자의 연결 요청을 한 줄로 세웁니다. 두 코드로 같은 대상자를 동시에 연결해도 연결은 하나만 생깁니다.
        await repo.lockUser(tx, guardianUserId);
        if (await repo.isLinked(tx, { recipientId: invite.recipientId, userId: guardianUserId })) {
          throw appErrorOf("GUARDIAN_ALREADY_LINKED");
        }
        if (!(await repo.consumeInvite(tx, invite.id, guardianUserId))) {
          // 확인한 뒤에 다른 요청이 먼저 썼거나 취소·만료됨.
          const latest = await repo.findInvite(tx, invite.id);
          throw appErrorOf(latest?.usedAt ? "REGISTRATION_CODE_USED" : "REGISTRATION_CODE_EXPIRED");
        }
        const guardian = await repo.insertGuardian(tx, { recipientId: invite.recipientId, userId: guardianUserId, relationship: body.relationship });
        await createAuditLog({ store: createAuditStore(tx) }).record({
          action: "GUARDIAN_LINKED",
          actor: { type: "USER", id: guardianUserId },
          targetId: invite.recipientId,
          result: "SUCCESS",
          detail: { guardianId: guardian.id, guardianUserId, inviteId: invite.id },
          traceId,
        });
        return guardian.id;
      });
      logger.info("보호자가 초대 코드로 대상자를 더 연결함", { traceId, userId: guardianUserId, guardianId, inviteId: invite.id });
      return { id: guardianId, recipientId: invite.recipientId };
    },
  };
}

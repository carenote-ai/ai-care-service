import {
  formatGuardianInviteCode,
  type CursorQuery,
  type GuardianInviteCreateResponse,
  type GuardianInviteListItem,
  type RecipientGuardian,
  type Role,
} from "@ai-care/contracts";
import { appErrorOf, createAuditLog, decodeCursor, encodeCursor, notFound, type DetectionConfig, type Logger } from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import * as repo from "./guardians.repository.js";
import { generateGuardianInviteCode, guardianInviteStatusOf, hashGuardianInviteCode } from "./invite-code.js";

// 보호자 초대 코드 발급·목록·취소와 연결된 보호자 목록·연결 해제 (관리자, 명세 02 F-RCP-04, 06장 2-2, 이슈 #119).
// - 역할 확인은 라우터가 하고, 이 서비스가 한 번 더 합니다.
// - 초대 코드 원문은 발급 응답에만 싣습니다. DB에는 해시만 두고, 로그·감사 로그에는 코드·해시·이름·전화번호를 남기지 않습니다.
// - 연결 해제는 `unlinked_at`을 채웁니다. 보고서·사건·알림은 모두 연결 중(`unlinked_at`이 null)인 보호자에게만 열리므로 다음 요청부터 거절됩니다.
// - 공유 알림 켜기·끄기는 `PATCH /recipients/{recipientId}`(`isGuardianAlertEnabled`, #90)입니다.

export interface GuardiansDeps {
  db: NodePgDatabase<typeof schema>;
  config: DetectionConfig;
  logger: Logger;
}

export interface GuardiansActor {
  userId: string;
  role: Role;
}

/** 커서의 시각은 DB가 준 글자(마이크로초)입니다. 그 모양만 받습니다. */
const CursorPayload = z.object({
  at: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2}){0,2}$/),
  id: z.uuid(),
});

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export function createGuardiansService(deps: GuardiansDeps) {
  const { db, logger } = deps;
  const ttlHour = deps.config.auth.guardian_invite_ttl_hour;

  function assertAdmin(actor: GuardiansActor): void {
    if (actor.role !== "ADMIN") {
      throw appErrorOf("AUTH_ROLE_FORBIDDEN");
    }
  }

  async function assertRecipient(recipientId: string): Promise<void> {
    if (!(await repo.recipientExists(db, recipientId))) {
      throw notFound();
    }
  }

  const cursorOf = (query: CursorQuery) => (query.cursor ? decodeCursor(query.cursor, CursorPayload) : undefined);

  function pageOf<R extends { id: string; cursorAt: string }, T>(rows: R[], limit: number, map: (row: R) => T): Page<T> {
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { items: page.map(map), nextCursor: rows.length > limit && last ? encodeCursor({ at: last.cursorAt, id: last.id }) : null };
  }

  return {
    /**
     * `POST /recipients/{recipientId}/guardian-invites` — 1회용 초대 코드. `auth.guardian_invite_ttl_hour` 뒤(DB 시각)에 만료됩니다.
     * 보호자마다 따로 발급하므로 앞의 대기 중 코드는 그대로 둡니다(부록 B 340번 ⑤).
     */
    async issueInvite(actor: GuardiansActor, recipientId: string, traceId: string): Promise<GuardianInviteCreateResponse> {
      assertAdmin(actor);
      await assertRecipient(recipientId);
      const code = generateGuardianInviteCode();
      const row = await repo.insertInvite(db, { recipientId, codeHash: hashGuardianInviteCode(code), createdBy: actor.userId, ttlHour });
      logger.info("보호자 초대 코드를 발급함", { traceId, userId: actor.userId, recipientId, inviteId: row.id });
      return { inviteId: row.id, code: formatGuardianInviteCode(code), expiresAt: row.expiresAt.toISOString() };
    },

    /** `GET /recipients/{recipientId}/guardian-invites` — 코드 원문 없이 상태와 시각만 */
    async listInvites(actor: GuardiansActor, recipientId: string, query: CursorQuery): Promise<Page<GuardianInviteListItem>> {
      assertAdmin(actor);
      await assertRecipient(recipientId);
      const rows = await repo.listInvites(db, { recipientId, cursor: cursorOf(query), limit: query.limit });
      return pageOf(rows, query.limit, (row) => ({
        id: row.id,
        status: guardianInviteStatusOf(row, new Date(row.now)),
        createdAt: row.createdAt.toISOString(),
        expiresAt: row.expiresAt.toISOString(),
        usedAt: row.usedAt?.toISOString() ?? null,
        cancelledAt: row.cancelledAt?.toISOString() ?? null,
      }));
    },

    /** `DELETE /guardian-invites/{inviteId}` — 취소. 이미 취소했으면 그대로 두고, 이미 쓴 코드는 409 `REGISTRATION_CODE_USED`입니다. */
    async cancelInvite(actor: GuardiansActor, inviteId: string, traceId: string): Promise<void> {
      assertAdmin(actor);
      if (await repo.cancelInvite(db, inviteId)) {
        logger.info("보호자 초대 코드를 취소함", { traceId, userId: actor.userId, inviteId });
        return;
      }
      const existing = await repo.findInvite(db, inviteId);
      if (!existing) {
        throw notFound();
      }
      if (existing.usedAt !== null) {
        throw appErrorOf("REGISTRATION_CODE_USED");
      }
    },

    /** `GET /recipients/{recipientId}/guardians` — 연결 중인 보호자. 전화번호는 싣지 않습니다(01장 3). */
    async listGuardians(actor: GuardiansActor, recipientId: string, query: CursorQuery): Promise<Page<RecipientGuardian>> {
      assertAdmin(actor);
      await assertRecipient(recipientId);
      const rows = await repo.listGuardians(db, { recipientId, cursor: cursorOf(query), limit: query.limit });
      return pageOf(rows, query.limit, (row) => ({
        id: row.id,
        userId: row.userId,
        name: row.name,
        relationship: row.relationship,
        linkedAt: row.linkedAt.toISOString(),
      }));
    },

    /** `DELETE /guardians/{guardianId}` — 연결 해제와 감사 로그가 한 트랜잭션입니다. 이미 끊은 연결이면 감사 로그를 더 남기지 않습니다. */
    async unlink(actor: GuardiansActor, guardianId: string, traceId: string): Promise<void> {
      assertAdmin(actor);
      const unlinked = await db.transaction(async (tx) => {
        const row = await repo.unlinkGuardian(tx, guardianId);
        if (row) {
          await createAuditLog({ store: createAuditStore(tx) }).record({
            action: "GUARDIAN_UNLINKED",
            actor: { type: "USER", id: actor.userId },
            targetId: row.recipientId,
            result: "SUCCESS",
            detail: { guardianId, guardianUserId: row.userId },
            traceId,
          });
        }
        return row;
      });
      if (unlinked) {
        logger.info("보호자 연결을 끊음", { traceId, userId: actor.userId, guardianId });
        return;
      }
      if (!(await repo.guardianExists(db, guardianId))) {
        throw notFound();
      }
    },
  };
}

import type { Role } from "@ai-care/contracts";
import { appErrorOf, notFound } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import { z } from "zod";

// 대상자 관련 API의 배정·연결 확인 공통 함수 (이슈 #82, 명세 01장 2·3, 공통 규약 5-5).
// 모든 대상자 관련 서비스는 라우터의 역할 확인과 별도로 이 함수를 서비스 계층에서 부릅니다.
// 배정·연결되지 않은 대상은 없는 대상과 같은 404 `RESOURCE_NOT_FOUND`로 답합니다(공통 규약 5-5, 명세 부록 B 27번, 보안 결정 12/21, #898).
// 403은 숨길 존재가 없는 경우에만 씁니다. 볼 수 있는 대상자에 대한 동작 제한(1·2차 담당자만 되는 동작)은 403 `AUTH_ROLE_FORBIDDEN`입니다.

const { guardians, recipientAssignments } = schema;

export interface RecipientActor {
  userId: string;
  role: Role;
}

export interface RecipientAccessOptions {
  /** 참이면 1·2차(`alert_priority`가 있는) 배정자만 통과합니다. 사건 조치·실시간 열람처럼 1·2차에게만 열린 동작에 씁니다. 보호자는 통과하지 못합니다. */
  alertAssigneeOnly?: boolean;
}

/**
 * 이 사용자가 이 대상자에 접근할 수 있는지.
 * - 생활지원사·사회복지사: 그 대상자에 배정돼 있어야 합니다(`recipient_assignments`).
 * - 보호자: 그 대상자와 연결 중이어야 합니다(`guardians.unlinked_at`이 null).
 * - 관리자: 조회는 모든 대상자입니다. 관리자가 해서는 안 되는 동작(조치·승인 등)은 역할 확인(`RouteAccess.roles`)이 막습니다(S17).
 * - 그 밖의 역할(`RECIPIENT`)은 사용자 토큰으로 대상자 데이터에 접근하지 않습니다.
 */
export async function canAccessRecipient(
  db: DbExecutor,
  actor: RecipientActor,
  recipientId: string,
  options: RecipientAccessOptions = {},
): Promise<boolean> {
  if (!z.uuid().safeParse(recipientId).success) {
    return false;
  }
  switch (actor.role) {
    case "ADMIN":
      return options.alertAssigneeOnly !== true;
    case "CARE_WORKER":
    case "SOCIAL_WORKER": {
      const [row] = await db
        .select({ id: recipientAssignments.id, alertPriority: recipientAssignments.alertPriority })
        .from(recipientAssignments)
        .where(and(eq(recipientAssignments.recipientId, recipientId), eq(recipientAssignments.userId, actor.userId)))
        .limit(1);
      return row !== undefined && (options.alertAssigneeOnly !== true || row.alertPriority !== null);
    }
    case "GUARDIAN": {
      if (options.alertAssigneeOnly === true) {
        return false;
      }
      const [row] = await db
        .select({ id: guardians.id })
        .from(guardians)
        .where(and(eq(guardians.recipientId, recipientId), eq(guardians.userId, actor.userId), isNull(guardians.unlinkedAt)))
        .limit(1);
      return row !== undefined;
    }
    default:
      return false;
  }
}

/**
 * 접근할 수 없으면 404 `RESOURCE_NOT_FOUND`를 던집니다. 없는 대상자와 응답이 같아 있는지를 알려 주지 않습니다.
 * `alertAssigneeOnly`로 막혔지만 대상자는 볼 수 있으면(배정은 됐지만 1·2차가 아님) 숨길 것이 없으므로 403 `AUTH_ROLE_FORBIDDEN`입니다.
 */
export async function assertRecipientAccess(
  db: DbExecutor,
  actor: RecipientActor,
  recipientId: string,
  options: RecipientAccessOptions = {},
): Promise<void> {
  if (await canAccessRecipient(db, actor, recipientId, options)) {
    return;
  }
  if (options.alertAssigneeOnly === true && (await canAccessRecipient(db, actor, recipientId))) {
    throw appErrorOf("AUTH_ROLE_FORBIDDEN");
  }
  throw notFound();
}

/**
 * `canAccessRecipient`와 같은 규칙을 목록 쿼리 안에 쓰는 SQL 조각입니다(알림함 목록과 읽지 않은 수가 같은 기준을 쓰게 한 곳에 둠, #180).
 * `recipientIdSql`이 가리키는 대상자에 접근할 수 있으면 참입니다. 대상자가 없는(null) 행은 호출하는 쪽이 따로 처리합니다.
 * 생활지원사·사회복지사는 배정, 보호자는 연결 중인 것, 관리자는 모두 참입니다. 그 밖의 역할은 거짓입니다. 규칙을 바꾸면 `canAccessRecipient`와 함께 바꿉니다(`notifications/inbox.db.test.ts`가 둘이 같은 결과를 내는지 봅니다).
 */
export function recipientAccessSql(actor: RecipientActor, recipientIdSql: SQL): SQL {
  switch (actor.role) {
    case "ADMIN":
      return sql`true`;
    case "CARE_WORKER":
    case "SOCIAL_WORKER":
      return sql`exists (select 1 from ${recipientAssignments} where ${recipientAssignments.recipientId} = ${recipientIdSql} and ${recipientAssignments.userId} = ${actor.userId})`;
    case "GUARDIAN":
      return sql`exists (select 1 from ${guardians} where ${guardians.recipientId} = ${recipientIdSql} and ${guardians.userId} = ${actor.userId} and ${isNull(guardians.unlinkedAt)})`;
    default:
      return sql`false`;
  }
}

import type { Role } from "@ai-care/contracts";
import { appErrorOf } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

// 대상자 관련 API의 배정·연결 확인 공통 함수 (이슈 #82, 명세 01장 2·3, 공통 규약 5-5).
// 모든 대상자 관련 서비스는 라우터의 역할 확인과 별도로 이 함수를 서비스 계층에서 부릅니다.
// 권한이 없는 대상은 403 `RECIPIENT_NOT_ASSIGNED`로 답합니다(404로 답할지는 보안 파트와 정함, 보안 확인 전).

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

/** 접근할 수 없으면 403 `RECIPIENT_NOT_ASSIGNED`를 던집니다. 없는 대상자도 같은 응답입니다(존재 여부를 알려 주지 않음). */
export async function assertRecipientAccess(
  db: DbExecutor,
  actor: RecipientActor,
  recipientId: string,
  options: RecipientAccessOptions = {},
): Promise<void> {
  if (!(await canAccessRecipient(db, actor, recipientId, options))) {
    throw appErrorOf("RECIPIENT_NOT_ASSIGNED");
  }
}

import { and, eq, inArray } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DbExecutor } from "../queue/index.js";

const { recipientAssignments } = schema;

/** 1·2차 담당자(배정 표의 `alert_priority` 1·2). 사건 알림과 기기 끊김 알림이 같은 함수를 씁니다. */
export async function findAlertAssignees(db: DbExecutor, recipientId: string): Promise<{ first: string | null; second: string | null }> {
  const rows = await db
    .select({ userId: recipientAssignments.userId, priority: recipientAssignments.alertPriority })
    .from(recipientAssignments)
    .where(and(eq(recipientAssignments.recipientId, recipientId), inArray(recipientAssignments.alertPriority, [1, 2])));
  return {
    first: rows.find((r) => r.priority === 1)?.userId ?? null,
    second: rows.find((r) => r.priority === 2)?.userId ?? null,
  };
}

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AuditStore } from "../audit/log.js";
import * as schema from "./schema/index.js";

/**
 * `audit_logs`에 새 줄만 넣는 저장소(`createAuditLog`의 `store`). 수정·삭제는 하지 않습니다(DB 트리거도 막음, #79).
 * `event_id`가 같은 줄이 이미 있으면 넣지 않고 오류도 내지 않습니다. 여러 줄은 한 문장으로 넣으므로 모두 들어가거나 모두 안 들어갑니다.
 */
export function createAuditStore(db: Pick<NodePgDatabase<typeof schema>, "insert">): AuditStore {
  return {
    async insertMany(rows) {
      if (rows.length === 0) {
        return [];
      }
      const inserted = await db
        .insert(schema.auditLogs)
        .values(rows)
        .onConflictDoNothing({ target: schema.auditLogs.eventId })
        .returning({ eventId: schema.auditLogs.eventId });
      return inserted.map((r) => r.eventId);
    },
  };
}

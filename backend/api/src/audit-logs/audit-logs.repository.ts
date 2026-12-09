import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";

const { auditLogs } = schema;

/** 목록 한 줄. 화면(`AD-070`)에 쓰는 칼럼만 읽습니다. `detail`·`event_id`·`trace_id`는 읽지 않습니다(허용 목록). */
export interface AuditLogRow {
  id: string;
  occurredAt: Date;
  /** 커서용. 마이크로초까지 그대로 담은 DB의 문자열(JS 시각은 밀리초라 줄을 건너뛸 수 있음) */
  occurredAtText: string;
  actorType: string;
  actorId: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  result: string;
}

export interface AuditLogFilter {
  /** 이 시각 이상(오프셋을 붙인 ISO 8601) */
  from?: string | undefined;
  /** 이 시각 미만(오프셋을 붙인 ISO 8601) */
  to?: string | undefined;
  /** 사용자(주체 종류 `USER`)의 ID */
  actorId?: string | undefined;
  action?: string | undefined;
  /** 앞 쪽의 마지막 줄. 이 줄보다 뒤의 줄만 읽습니다. */
  after?: { occurredAtText: string; id: string } | undefined;
  limit: number;
}

/** 감사 로그를 시각 최신순, 같으면 ID 내림차순으로 `limit`건 읽습니다. 읽기만 하고 고치지 않습니다. */
export function findAuditLogs(db: DbExecutor, filter: AuditLogFilter): Promise<AuditLogRow[]> {
  const conditions: SQL[] = [];
  if (filter.from !== undefined) conditions.push(sql`${auditLogs.occurredAt} >= ${filter.from}::timestamptz`);
  if (filter.to !== undefined) conditions.push(sql`${auditLogs.occurredAt} < ${filter.to}::timestamptz`);
  if (filter.actorId !== undefined) {
    conditions.push(eq(auditLogs.actorType, "USER"), eq(auditLogs.actorId, filter.actorId));
  }
  if (filter.action !== undefined) conditions.push(eq(auditLogs.action, filter.action));
  if (filter.after !== undefined) {
    // 정렬이 모두 내림차순이라 행 비교 하나로 "이 줄보다 뒤"를 고릅니다.
    conditions.push(sql`(${auditLogs.occurredAt}, ${auditLogs.id}) < (${filter.after.occurredAtText}::timestamptz, ${filter.after.id}::uuid)`);
  }
  return db
    .select({
      id: auditLogs.id,
      occurredAt: auditLogs.occurredAt,
      occurredAtText: sql<string>`${auditLogs.occurredAt}::text`,
      actorType: auditLogs.actorType,
      actorId: auditLogs.actorId,
      action: auditLogs.action,
      targetType: auditLogs.targetType,
      targetId: auditLogs.targetId,
      result: auditLogs.result,
    })
    .from(auditLogs)
    .where(and(...conditions))
    .orderBy(desc(auditLogs.occurredAt), desc(auditLogs.id))
    .limit(filter.limit);
}

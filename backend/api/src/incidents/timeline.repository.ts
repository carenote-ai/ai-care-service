import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { eq, sql } from "drizzle-orm";

// 사건 타임라인이 읽는 쿼리 (명세 03 F-INC-06의 `P0` 부분, 06장 8-6, 이슈 #137)와 메모 추가(`incident_notes`, #178).
// 자동 기록(`incident_events` 등)은 읽기만 하고 고치지 않습니다. 메모도 더하기만 하고 고치거나 지우지 않습니다.
// 사건 생성·조치·종료는 `incident_events`에 없어 `incidents`·`incident_actions`·`notification_events`에서 읽습니다(06장 3-4, G-53).
// 이름·주소·전화번호·알림 문구 칸은 읽지 않습니다.

const { incidentNotes, incidents, recipients } = schema;

export interface TimelineIncidentRow {
  id: string;
  recipientId: string;
  agencyId: string;
  type: (typeof incidents.$inferSelect)["type"];
  status: (typeof incidents.$inferSelect)["status"];
  detectedAt: Date;
  closedAt: Date | null;
  closeMethod: (typeof incidents.$inferSelect)["closeMethod"];
  outcome: (typeof incidents.$inferSelect)["outcome"];
  outcomeAt: Date | null;
}

export async function findTimelineIncident(db: DbExecutor, incidentId: string): Promise<TimelineIncidentRow | null> {
  const [row] = await db
    .select({
      id: incidents.id,
      recipientId: incidents.recipientId,
      agencyId: recipients.agencyId,
      type: incidents.type,
      status: incidents.status,
      detectedAt: incidents.detectedAt,
      closedAt: incidents.closedAt,
      closeMethod: incidents.closeMethod,
      outcome: incidents.outcome,
      outcomeAt: incidents.outcomeAt,
    })
    .from(incidents)
    .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
    .where(eq(incidents.id, incidentId))
    .limit(1);
  return row ?? null;
}

/**
 * 메모 한 줄을 더합니다. `notedAt`이 없으면 DB 시각입니다.
 * `notedAt`이 있으면 사건 감지 시각 이후이고 DB 시각 이전일 때만 넣습니다(기기 시계를 믿지 않음). 넣지 않았으면 null입니다.
 */
export async function insertNote(
  db: DbExecutor,
  input: { incidentId: string; userId: string; content: string; notedAt: Date | null },
): Promise<{ notedAt: Date; content: string } | null> {
  const notedAt = input.notedAt === null ? sql`now()` : sql`${input.notedAt.toISOString()}::timestamptz`;
  const rows = await db.execute<{ noted_at: Date | string; content: string }>(sql`
    insert into ${incidentNotes} (incident_id, user_id, noted_at, content)
    select ${input.incidentId}::uuid, ${input.userId}::uuid, ${notedAt}, ${input.content}
    from ${incidents} i
    where i.id = ${input.incidentId}::uuid and ${notedAt} >= i.detected_at and ${notedAt} <= now()
    returning noted_at, content`);
  const row = rows.rows[0];
  return row ? { notedAt: new Date(row.noted_at), content: row.content } : null;
}

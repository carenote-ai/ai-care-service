import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { eq } from "drizzle-orm";

// 사건 타임라인이 읽는 쿼리 (명세 03 F-INC-06의 `P0` 부분, 06장 8-6, 이슈 #137). 읽기만 하고 어떤 행도 고치지 않습니다.
// 사건 생성·조치·종료는 `incident_events`에 없어 `incidents`·`incident_actions`·`notification_events`에서 읽습니다(06장 3-4, G-53).
// 이름·주소·전화번호·알림 문구 칸은 읽지 않습니다.

const { incidents, recipients } = schema;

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

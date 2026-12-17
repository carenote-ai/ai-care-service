import type { OfflineViewLogRequest, OfflineViewLogResponse } from "@ai-care/contracts";
import { createAuditLog, notFound } from "@ai-care/shared";
import { createAuditStore, schema } from "@ai-care/shared/db";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { assertRecipientAccess, type RecipientActor } from "../auth/assignment.js";

// 서버 없이 본 기록 올리기 (명세 02 F-OPS-05·07, 06장 `POST /offline-view-logs`, 이슈 #123).
// 담당자 폰이 서버에 닿지 않는 동안 연결 실패 화면(`CM-090`)에서 본 전화번호를 폰에 남겼다가 나중에 올립니다.
// 감사 로그는 `INCIDENT_PHONE_VIEWED`(대상 사건)로, 본 시각은 그대로 두고 "늦게 기록됨"을 `detail`에 남깁니다.
// 같은 `eventId`는 한 줄입니다(감사 로그의 `event_id` 유일).

export interface OfflineViewLogsDeps {
  db: NodePgDatabase<typeof schema>;
}

export function createOfflineViewLogsService(deps: OfflineViewLogsDeps) {
  const { db } = deps;
  const audit = createAuditLog({ store: createAuditStore(db) });

  return {
    async record(actor: RecipientActor, body: OfflineViewLogRequest, traceId: string): Promise<OfflineViewLogResponse> {
      // 1·2차로 배정된 담당자만 서버 없이 보는 목록을 받으므로, 올리는 사람도 같은 조건입니다.
      await assertRecipientAccess(db, actor, body.recipientId, { alertAssigneeOnly: true });
      const [incident] = await db
        .select({ id: schema.incidents.id })
        .from(schema.incidents)
        .where(and(eq(schema.incidents.id, body.incidentId), eq(schema.incidents.recipientId, body.recipientId)))
        .limit(1);
      if (!incident) {
        throw notFound();
      }
      const written = await audit.record({
        action: "INCIDENT_PHONE_VIEWED",
        actor: { type: "USER", id: actor.userId },
        targetId: body.incidentId,
        result: "SUCCESS",
        detail: { recipientId: body.recipientId, source: "OFFLINE_CACHE" },
        occurredAt: new Date(body.viewedAt),
        eventId: body.eventId,
        traceId,
        late: true,
      });
      return { eventId: written.eventId, isDuplicate: !written.inserted };
    },
  };
}

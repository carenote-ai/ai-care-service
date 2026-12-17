import type { Role, TimelineEntry } from "@ai-care/contracts";
import { appErrorOf, notFound } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import { loadIncidentTimeline } from "@ai-care/shared/incident";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { assertRecipientAccess } from "../auth/assignment.js";
import { requireAdminAgencyId } from "./incidents.repository.js";
import * as repo from "./timeline.repository.js";

// 사건 타임라인 `GET /incidents/{incidentId}/timeline` (명세 03 F-INC-06의 `P0` 부분, 06장 8-6, 이슈 #137).
// 관리자 사건 모니터(`AD-060`)가 씁니다. 담당자 화면의 타임라인 영역과 메모 추가는 #178(`P1`)입니다.
// 줄을 만드는 일은 `@ai-care/shared/incident`의 `loadIncidentTimeline`이 하고, 여기서는 누가 볼 수 있는지만 확인합니다.

export interface TimelineDeps {
  db: NodePgDatabase<typeof schema>;
}

export interface TimelineActor {
  userId: string;
  role: Role;
}

/** 타임라인을 부를 수 있는 역할 */
const TIMELINE_ROLES = new Set<string>(["CARE_WORKER", "SOCIAL_WORKER", "ADMIN"]);

export function createTimelineService(deps: TimelineDeps) {
  const { db } = deps;

  return {
    /**
     * 배정된 담당자(없으면 403 `RECIPIENT_NOT_ASSIGNED`)와 관리자가 부릅니다. 보호자에게는 주지 않습니다(라우터의 역할 확인).
     * 관리자에게 기관이 있으면 다른 기관의 사건은 없는 사건과 같이 404입니다.
     */
    async get(actor: TimelineActor, incidentId: string): Promise<TimelineEntry[]> {
      // 보호자에게는 주지 않습니다. 라우터의 역할 확인과 별도로 여기서 한 번 더 확인합니다(규약 5-5).
      if (!TIMELINE_ROLES.has(actor.role)) throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      const incident = await repo.findTimelineIncident(db, incidentId);
      if (!incident) throw notFound();
      await assertRecipientAccess(db, actor, incident.recipientId);
      if (actor.role === "ADMIN") {
        const agencyId = await requireAdminAgencyId(db, actor.userId);
        if (agencyId !== null && agencyId !== incident.agencyId) throw notFound();
      }

      return loadIncidentTimeline(db, incident);
    },
  };
}

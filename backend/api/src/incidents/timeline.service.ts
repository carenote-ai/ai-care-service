import type { Role, TimelineEntry, TimelineNoteCreateRequest, TimelineNoteCreateResponse } from "@ai-care/contracts";
import { appErrorOf, notFound } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import { loadIncidentTimeline, noteEntry } from "@ai-care/shared/incident";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { assertRecipientAccess } from "../auth/assignment.js";
import { requireAdminAgencyId } from "./incidents.repository.js";
import * as repo from "./timeline.repository.js";

// 사건 타임라인 `GET /incidents/{incidentId}/timeline` (명세 03 F-INC-06의 `P0` 부분, 06장 8-6, 이슈 #137).
// 관리자 사건 모니터(`AD-060`)와 담당자 화면의 타임라인 영역(`ST-020`·`ST-031`, #178)이 씁니다.
// 메모 추가 `POST /incidents/{incidentId}/timeline-notes`(#178): 배정된 담당자만. 자동 기록을 고치는 API는 두지 않습니다.
// 줄을 만드는 일은 `@ai-care/shared/incident`의 `loadIncidentTimeline`이 하고, 여기서는 누가 볼 수 있는지만 확인합니다.

export interface TimelineDeps {
  db: NodePgDatabase<typeof schema>;
}

export interface TimelineActor {
  userId: string;
  role: Role;
}

/** 메모를 더할 수 있는 역할(06장 2 "담당자") */
const NOTE_ROLES = new Set<string>(["CARE_WORKER", "SOCIAL_WORKER"]);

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

    /**
     * 메모를 더합니다. 배정되지 않았으면 403 `RECIPIENT_NOT_ASSIGNED`, 관리자·보호자는 403 `AUTH_ROLE_FORBIDDEN`(라우터와 여기 두 번).
     * 끝난 사건에도 더할 수 있습니다(사건 보고서 보완, 04 F-RPT-06). `notedAt`이 감지 시각보다 앞이거나 서버 시각보다 뒤면 400 `VALIDATION_FAILED`.
     * 메모 글은 로그에 남기지 않습니다(사람이 쓴 글이라 개인정보가 들어갈 수 있음).
     */
    async addNote(actor: TimelineActor, incidentId: string, body: TimelineNoteCreateRequest): Promise<TimelineNoteCreateResponse> {
      if (!NOTE_ROLES.has(actor.role)) throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      const incident = await repo.findTimelineIncident(db, incidentId);
      if (!incident) throw notFound();
      await assertRecipientAccess(db, actor, incident.recipientId);
      const note = await repo.insertNote(db, { incidentId, userId: actor.userId, content: body.text, notedAt: body.notedAt ? new Date(body.notedAt) : null });
      if (!note) throw appErrorOf("VALIDATION_FAILED", { fields: [{ field: "notedAt", reason: "OUT_OF_RANGE" }] });
      return noteEntry(note) as TimelineNoteCreateResponse;
    },
  };
}

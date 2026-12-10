import { TimelineKind, type Role, type TimelineEntry } from "@ai-care/contracts";
import { notFound } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { assertRecipientAccess } from "../auth/assignment.js";
import { findAdminAgencyId } from "./incidents.repository.js";
import * as repo from "./timeline.repository.js";

// 사건 타임라인 `GET /incidents/{incidentId}/timeline` (명세 03 F-INC-06의 `P0` 부분, 06장 8-6, 이슈 #137).
// 관리자 사건 모니터(`AD-060`)가 씁니다. 담당자 화면의 타임라인 영역과 메모 추가는 #178(`P1`)입니다.
// `incident_events`(단계 전환·재확인 결과 등)에 사건 생성(`incidents`), 조치(`incident_actions`), 발송·도착·열람·실패(`notification_events`),
// 결과 분류·종료(`incidents`)를 더해 시간순으로 돌려줍니다(06장 3-4, G-53). 읽기만 하고 어떤 행도 고치지 않습니다.
// `detail`에는 ID·코드·횟수만 넣습니다(이름·주소·전화번호·알림 문구 없음). 줄마다 넣는 키는 아래에서 하나씩 고릅니다(허용 목록).

export interface TimelineDeps {
  db: NodePgDatabase<typeof schema>;
}

export interface TimelineActor {
  userId: string;
  role: Role;
}

/** `incident_events.kind` 가운데 타임라인 종류(06장 8-6)에 있는 것만 보여 줍니다. 그 밖의 종류(사건 모드 시작·끝 등)는 내보내지 않습니다. */
const TIMELINE_KINDS = new Set<string>(TimelineKind.options);
const isTimelineKind = (kind: string): kind is TimelineKind => TIMELINE_KINDS.has(kind);

/** 알림 상태 → 타임라인 종류. `QUEUED`(발송 요청)와 `ACTED`(조치 줄이 따로 있음)는 줄을 만들지 않습니다. */
const PUSH_KIND = { SENT: "PUSH_SENT", DELIVERED: "PUSH_DELIVERED", READ: "PUSH_READ", FAILED: "PUSH_FAILED" } as const;

/** 같은 시각일 때의 순서: 감지가 맨 앞, 종료가 맨 뒤 */
const RANK: Partial<Record<TimelineKind, number>> = { DETECTED: 0, OUTCOME: 8, CLOSED: 9 };

function detailOf(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export function createTimelineService(deps: TimelineDeps) {
  const { db } = deps;

  return {
    /**
     * 배정된 담당자(없으면 403 `RECIPIENT_NOT_ASSIGNED`)와 관리자가 부릅니다. 보호자에게는 주지 않습니다(라우터의 역할 확인).
     * 관리자에게 기관이 있으면 다른 기관의 사건은 없는 사건과 같이 404입니다.
     */
    async get(actor: TimelineActor, incidentId: string): Promise<TimelineEntry[]> {
      const incident = await repo.findTimelineIncident(db, incidentId);
      if (!incident) throw notFound();
      await assertRecipientAccess(db, actor, incident.recipientId);
      if (actor.role === "ADMIN") {
        const agencyId = await findAdminAgencyId(db, actor.userId);
        if (agencyId !== null && agencyId !== incident.agencyId) throw notFound();
      }

      const [deviceLabel, events, pushes, actions] = await Promise.all([
        repo.findFirstCameraLabel(db, incident.id),
        repo.listIncidentEvents(db, incident.id),
        repo.listNotificationEvents(db, incident.id),
        repo.listTimelineActions(db, incident.id),
      ]);

      const rows: Array<{ at: Date; kind: TimelineKind; detail: Record<string, unknown> }> = [];
      rows.push({ at: incident.detectedAt, kind: "DETECTED", detail: { type: incident.type, deviceLabel } });
      for (const event of events) {
        if (isTimelineKind(event.kind)) rows.push({ at: event.occurredAt, kind: event.kind, detail: detailOf(event.detail) });
      }
      for (const push of pushes) {
        if (push.status === "SENT" || push.status === "DELIVERED" || push.status === "READ" || push.status === "FAILED") {
          rows.push({
            at: push.occurredAt,
            kind: PUSH_KIND[push.status],
            detail: {
              notificationId: push.notificationId,
              type: push.type,
              step: push.step === 1 || push.step === 2 ? push.step : null,
              receiverRole: push.receiverRole ?? null,
              // 도착·열람의 `at`은 앱이 본 시각이라 기기 시계에 따라 앞뒤가 바뀔 수 있습니다. 서버가 받은 시각을 함께 줍니다.
              recordedAt: push.recordedAt.toISOString(),
            },
          });
        }
      }
      for (const action of actions) {
        rows.push({ at: action.actedAt, kind: "ACTION", detail: { actionId: action.id, actionType: action.actionType, closeMethod: action.closeMethod, actedBy: action.userId } });
      }
      if (incident.outcome !== null && incident.outcomeAt !== null) {
        rows.push({ at: incident.outcomeAt, kind: "OUTCOME", detail: { outcome: incident.outcome } });
      }
      if (incident.closedAt !== null) {
        rows.push({ at: incident.closedAt, kind: "CLOSED", detail: { status: incident.status, closeMethod: incident.closeMethod } });
      }

      // 시간순. 같은 시각이면 감지 → 그 밖(넣은 순서) → 결과 분류 → 종료.
      return rows
        .map((row, index) => ({ row, index }))
        .sort((a, b) => a.row.at.getTime() - b.row.at.getTime() || (RANK[a.row.kind] ?? 5) - (RANK[b.row.kind] ?? 5) || a.index - b.index)
        .map(({ row }) => ({ at: row.at.toISOString(), kind: row.kind, source: "AUTO" as const, detail: row.detail }));
    },
  };
}

// 사건 타임라인 줄 만들기 (명세 03 F-INC-06의 `P0` 부분, 06장 8-6, 이슈 #137). api의 `GET /incidents/{id}/timeline`과 사건 보고서 생성(#159)이 같이 씁니다.
// `incident_events`(단계 전환·재확인 결과 등)에 사건 생성(`incidents`), 조치(`incident_actions`), 발송·도착·열람·실패(`notification_events`),
// 결과 분류·종료(`incidents`), 담당자 메모(`incident_notes`, #178)를 더해 시간순으로 돌려줍니다(06장 3-4, G-53). 읽기만 하고 어떤 행도 고치지 않으며, 권한 확인은 부르는 쪽이 합니다.
// `detail`에는 ID·코드·횟수만 넣습니다(이름·주소·전화번호·알림 문구 없음). 알림·조치·종료 줄은 키를 하나씩 골라 넣고,
// `incident_events` 줄은 종류별 허용 목록(`EVENT_DETAIL_KEYS`)의 키만, 값이 숫자·불리언·코드일 때만 내보냅니다.
// 메모 줄만 사람이 쓴 글(`detail.text`, 06장 8-6)이 들어 있어 출처가 `INPUT`입니다. 메모 글은 로그·푸시·지표에 넣지 않습니다.
import { TimelineKind, type TimelineEntry } from "@ai-care/contracts";
import { asc, eq, inArray } from "drizzle-orm";
import type { incidents } from "../db/schema/index.js";
import * as schema from "../db/schema/index.js";
import type { DbExecutor } from "../queue/outbox.js";

const { devices, incidentActions, incidentDevices, incidentEvents, incidentNotes, notificationEvents, notifications, users } = schema;

export interface TimelineSourceIncident {
  id: string;
  type: (typeof incidents.$inferSelect)["type"];
  status: (typeof incidents.$inferSelect)["status"];
  detectedAt: Date;
  closedAt: Date | null;
  closeMethod: (typeof incidents.$inferSelect)["closeMethod"];
  outcome: (typeof incidents.$inferSelect)["outcome"];
  outcomeAt: Date | null;
}

/** `incident_events.kind` 가운데 타임라인 종류(06장 8-6)에 있는 것만 보여 줍니다. 그 밖의 종류(사건 모드 시작·끝 등)는 내보내지 않습니다. */
const TIMELINE_KINDS = new Set<string>(TimelineKind.options);
const isTimelineKind = (kind: string): kind is TimelineKind => TIMELINE_KINDS.has(kind);

/** 알림 상태 → 타임라인 종류. `QUEUED`(발송 요청)와 `ACTED`(조치 줄이 따로 있음)는 줄을 만들지 않습니다. */
const PUSH_KIND = { SENT: "PUSH_SENT", DELIVERED: "PUSH_DELIVERED", READ: "PUSH_READ", FAILED: "PUSH_FAILED" } as const;

/** 같은 시각일 때의 순서: 감지가 맨 앞, 종료가 맨 뒤 */
const RANK: Partial<Record<TimelineKind, number>> = { DETECTED: 0, OUTCOME: 8, CLOSED: 9 };

/** `incident_events.detail`에서 모든 종류에 공통으로 내보내는 키: 사유·단계·다음 동작 코드 */
const COMMON_KEYS = ["reason", "trigger", "step", "fromStep", "toStep", "fromPhase", "toPhase"] as const;

/**
 * 종류별로 더 내보내는 키(허용 목록). 여기에 없는 키는 저장돼 있어도 응답에 싣지 않습니다.
 * `NOTE`는 `incident_events.kind`에 없고 `incident_notes`에서 읽습니다(아래 `listIncidentNotes`).
 */
const EVENT_DETAIL_KEYS: Partial<Record<TimelineKind, readonly string[]>> = {
  LATE_RECORD: [...COMMON_KEYS, "lateBySec", "eventId"],
  STEP_CHANGED: [...COMMON_KEYS, "recentCallCount"],
  RECHECK: [...COMMON_KEYS, "result", "recheckRequestId", "isAutoCallEligible"],
  UNOBSERVED: COMMON_KEYS,
  CALL_HOLD: [...COMMON_KEYS, "reasons", "waitMin"],
  RECOVERED: COMMON_KEYS,
  RESUMED: COMMON_KEYS,
  HELP_REQUESTED: COMMON_KEYS,
  SELF_CHECK: [...COMMON_KEYS, "result"],
  ESCALATED_119: COMMON_KEYS,
  CALL_ACCEPTED: [...COMMON_KEYS, "attempts", "resendCount"],
  CALL_FAILED: [...COMMON_KEYS, "attempts", "resendCount"],
  CONTACT_VIEW_EXTENDED: COMMON_KEYS,
  DISPATCH_CHECK: [...COMMON_KEYS, "result"],
  CLOSE_CHECK: [...COMMON_KEYS, "result"],
};

/** 코드·ID 모양의 글자만(문장·이름·주소가 아님) */
const CODE = /^[A-Za-z0-9_.:-]{1,80}$/;
const isCode = (value: unknown): value is string => typeof value === "string" && CODE.test(value);

/** 허용 목록의 키 가운데 값이 숫자·불리언·코드(또는 코드 배열)인 것만 고릅니다. */
function detailOf(kind: TimelineKind, raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  const source = raw as Record<string, unknown>;
  for (const key of EVENT_DETAIL_KEYS[kind] ?? []) {
    const value = source[key];
    if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) || isCode(value)) out[key] = value;
    else if (Array.isArray(value) && value.length <= 20 && value.every(isCode)) out[key] = value;
  }
  return out;
}

/** 사건을 처음 감지한 카메라의 위치 라벨. 카메라 없이 생긴 사건(도움 요청 등)은 `null` */
export async function findFirstCameraLabel(db: DbExecutor, incidentId: string): Promise<string | null> {
  const [row] = await db
    .select({ label: devices.label })
    .from(incidentDevices)
    .innerJoin(devices, eq(devices.id, incidentDevices.deviceId))
    .where(eq(incidentDevices.incidentId, incidentId))
    .orderBy(asc(incidentDevices.detectedAt), asc(incidentDevices.createdAt))
    .limit(1);
  return row?.label ?? null;
}

async function listIncidentEvents(db: DbExecutor, incidentId: string) {
  return db
    .select({ kind: incidentEvents.kind, detail: incidentEvents.detail, occurredAt: incidentEvents.occurredAt })
    .from(incidentEvents)
    .where(eq(incidentEvents.incidentId, incidentId))
    .orderBy(asc(incidentEvents.occurredAt), asc(incidentEvents.createdAt));
}

/** 이 사건 알림의 발송·도착·열람·실패 이력. 시각은 `notification_events.occurred_at` 그대로입니다. */
async function listNotificationEvents(db: DbExecutor, incidentId: string) {
  return db
    .select({
      notificationId: notifications.id,
      type: notifications.type,
      step: notifications.step,
      receiverRole: users.role,
      status: notificationEvents.status,
      occurredAt: notificationEvents.occurredAt,
      recordedAt: notificationEvents.recordedAt,
    })
    .from(notificationEvents)
    .innerJoin(notifications, eq(notifications.id, notificationEvents.notificationId))
    .leftJoin(users, eq(users.id, notifications.userId))
    .where(inArray(notifications.incidentId, [incidentId]))
    .orderBy(asc(notificationEvents.occurredAt), asc(notificationEvents.recordedAt));
}

async function listTimelineActions(db: DbExecutor, incidentId: string) {
  return db
    .select({ id: incidentActions.id, userId: incidentActions.userId, actionType: incidentActions.actionType, closeMethod: incidentActions.closeMethod, actedAt: incidentActions.actedAt })
    .from(incidentActions)
    .where(eq(incidentActions.incidentId, incidentId))
    .orderBy(asc(incidentActions.actedAt), asc(incidentActions.createdAt));
}

/** 담당자 메모. `noted_at`(메모가 가리키는 시각) 순, 같으면 쓴 순서입니다. */
async function listIncidentNotes(db: DbExecutor, incidentId: string) {
  return db
    .select({ notedAt: incidentNotes.notedAt, content: incidentNotes.content })
    .from(incidentNotes)
    .where(eq(incidentNotes.incidentId, incidentId))
    .orderBy(asc(incidentNotes.notedAt), asc(incidentNotes.createdAt));
}

/** 메모 한 줄(06장 8-6의 `NOTE`). 메모 추가 API의 응답도 이 모양입니다. */
export function noteEntry(note: { notedAt: Date; content: string }): TimelineEntry {
  return { at: note.notedAt.toISOString(), kind: "NOTE", source: "INPUT", detail: { text: note.content } };
}

/** 사건 하나의 타임라인을 시간순으로 만듭니다. */
export async function loadIncidentTimeline(db: DbExecutor, incident: TimelineSourceIncident): Promise<TimelineEntry[]> {
  const [deviceLabel, events, pushes, actions, notes] = await Promise.all([
    findFirstCameraLabel(db, incident.id),
    listIncidentEvents(db, incident.id),
    listNotificationEvents(db, incident.id),
    listTimelineActions(db, incident.id),
    listIncidentNotes(db, incident.id),
  ]);

  const rows: Array<{ at: Date; kind: TimelineKind; detail: Record<string, unknown>; source?: "INPUT" }> = [];
  rows.push({ at: incident.detectedAt, kind: "DETECTED", detail: { type: incident.type, deviceLabel } });
  for (const event of events) {
    if (isTimelineKind(event.kind)) rows.push({ at: event.occurredAt, kind: event.kind, detail: detailOf(event.kind, event.detail) });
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
  for (const note of notes) {
    rows.push({ at: note.notedAt, kind: "NOTE", detail: { text: note.content }, source: "INPUT" });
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
    .map(({ row }) => ({ at: row.at.toISOString(), kind: row.kind, source: row.source ?? ("AUTO" as const), detail: row.detail }));
}

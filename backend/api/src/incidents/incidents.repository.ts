import type { EscalationPhase, FalseAlarmReason, IncidentOutcome, IncidentStatus, IncidentType, OutcomeClassifiableStatus } from "@ai-care/contracts";
import { appErrorOf } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, asc, desc, eq, gte, inArray, isNotNull, lt, max, min, ne, sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { OPEN_INCIDENT_STATUSES } from "./incident-access.js";

// 사건 조회가 읽고 쓰는 쿼리 (이슈 #130). 시각은 DB 시각(`now()`)으로 잽니다. 상세 주소·전화번호는 이 파일에서 암호문 그대로만 읽고, 복호화는 서비스가 합니다.

const {
  devices,
  emergencyCalls,
  incidentActions,
  incidentClips,
  incidentDevices,
  incidentEvents,
  incidents,
  liveRooms,
  notificationEvents,
  notifications,
  recipientAssignments,
  recipients,
  reports,
  users,
} = schema;

export type DbReader = DbExecutor;
export type DbTransactional = NodePgDatabase<typeof schema>;

export type IncidentRow = typeof incidents.$inferSelect;

/** DB 시각. 트랜잭션 안에서는 트랜잭션을 연 시각입니다. */
export async function dbNow(db: DbReader): Promise<Date> {
  const result = await db.execute<{ now: string | Date }>(sql`select now() as now`);
  return new Date(result.rows[0]!.now);
}

// ── 상세 ──

export interface DetailRow {
  incident: IncidentRow;
  recipient: {
    id: string;
    name: string;
    birthDate: string;
    gender: string;
    addressRegion: string;
    addressDetailEnc: string;
    phoneEnc: string | null;
    isGuardianAlertEnabled: boolean;
    /** 실시간 영상 동의 시각(없으면 미동의). 사건 상세의 `live.isVideoAvailable`에 씁니다(#182). */
    liveVideoConsentedAt: Date | null;
  };
}

const detailColumns = {
  incident: incidents,
  recipient: {
    id: recipients.id,
    name: recipients.name,
    birthDate: recipients.birthDate,
    gender: recipients.gender,
    addressRegion: recipients.addressRegion,
    addressDetailEnc: recipients.addressDetailEnc,
    phoneEnc: recipients.phoneEnc,
    isGuardianAlertEnabled: recipients.isGuardianAlertEnabled,
    liveVideoConsentedAt: recipients.liveVideoConsentedAt,
  },
} as const;

export async function findIncidentDetail(db: DbReader, incidentId: string): Promise<DetailRow | null> {
  const [row] = await db.select(detailColumns).from(incidents).innerJoin(recipients, eq(recipients.id, incidents.recipientId)).where(eq(incidents.id, incidentId)).limit(1);
  return row ?? null;
}

/**
 * 연장처럼 읽은 값을 고쳐 쓰는 동작: 행을 잠그고 읽습니다. 트랜잭션 안에서만 부릅니다.
 * 사건과 알림을 함께 잠그는 트랜잭션은 사건 → 알림 순서로 잠급니다(#304, 조치 저장의 `markStepNotificationsActed`·열람 보고).
 */
export async function lockIncident(db: DbReader, incidentId: string): Promise<DetailRow | null> {
  const [row] = await db
    .select(detailColumns)
    .from(incidents)
    .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
    .where(eq(incidents.id, incidentId))
    .limit(1)
    .for("update", { of: incidents });
  return row ?? null;
}

/** 호출한 담당자의 이 대상자 배정. 배정이 없으면 `null`, 알림 순서가 없는 배정이면 `{ alertPriority: null }`. */
export async function findViewerAssignment(db: DbReader, recipientId: string, userId: string): Promise<{ alertPriority: number | null } | null> {
  const [row] = await db
    .select({ alertPriority: recipientAssignments.alertPriority })
    .from(recipientAssignments)
    .where(and(eq(recipientAssignments.recipientId, recipientId), eq(recipientAssignments.userId, userId)))
    .limit(1);
  return row ?? null;
}

export interface ActionRow {
  incidentId: string;
  id: string;
  userId: string;
  userName: string;
  actionType: (typeof incidentActions.$inferSelect)["actionType"];
  actedAt: Date;
}

/**
 * 사건들의 조치. 오래된 것부터(같은 시각이면 기록한 순서).
 * 누움 확인을 낙상 체인으로 바꾼 요청(`ESCALATE_CHAIN`)은 사건을 끝내거나 담당자가 "조치했다"는 뜻이 아니라서 뺍니다(F-INC-08).
 * 넣으면 상세 응답의 조치로 보여 앱이 조치 버튼을 잠그고 열람·조치 판단이 "이미 조치함"으로 어긋납니다.
 */
export async function listActions(db: DbReader, incidentIds: readonly string[]): Promise<ActionRow[]> {
  if (incidentIds.length === 0) {
    return [];
  }
  return db
    .select({
      incidentId: incidentActions.incidentId,
      id: incidentActions.id,
      userId: incidentActions.userId,
      userName: users.name,
      actionType: incidentActions.actionType,
      actedAt: incidentActions.actedAt,
    })
    .from(incidentActions)
    .innerJoin(users, eq(users.id, incidentActions.userId))
    .where(and(inArray(incidentActions.incidentId, [...incidentIds]), ne(incidentActions.actionType, "ESCALATE_CHAIN")))
    .orderBy(asc(incidentActions.actedAt), asc(incidentActions.createdAt));
}

/**
 * 오탐 취소(F-INC-09, #179)로 이 사건들에서 만든 새 사건. 원래 사건 ID → 새 사건 ID입니다. 다시 열기는 원래 사건 잠금 아래에서 한 번만 만들므로
 * 원래 사건마다 많아야 한 건이지만, 있으면 가장 먼저 만든 것을 줍니다.
 */
export async function findReopenedIncidentIds(db: DbReader, incidentIds: readonly string[]): Promise<Map<string, string>> {
  if (incidentIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .select({ id: incidents.id, reopenedFromId: incidents.reopenedFromId })
    .from(incidents)
    .where(inArray(incidents.reopenedFromId, [...incidentIds]))
    .orderBy(asc(incidents.receivedAt));
  const found = new Map<string, string>();
  for (const row of rows) {
    if (row.reopenedFromId !== null && !found.has(row.reopenedFromId)) {
      found.set(row.reopenedFromId, row.id);
    }
  }
  return found;
}

export interface CameraRow {
  incidentId: string;
  deviceId: string;
  label: string;
  location: (typeof devices.$inferSelect)["location"];
  /** 그 카메라가 이 사건을 가장 최근에 감지한 시각 */
  detectedAt: Date;
}

/** 사건을 감지한 카메라. 카메라마다 가장 최근 감지 시각을 줍니다. */
export async function listCameras(db: DbReader, incidentIds: readonly string[]): Promise<CameraRow[]> {
  if (incidentIds.length === 0) {
    return [];
  }
  return db
    .select({
      incidentId: incidentDevices.incidentId,
      deviceId: devices.id,
      label: devices.label,
      location: devices.location,
      detectedAt: max(incidentDevices.detectedAt).mapWith(incidentDevices.detectedAt),
    })
    .from(incidentDevices)
    .innerJoin(devices, eq(devices.id, incidentDevices.deviceId))
    .where(inArray(incidentDevices.incidentId, [...incidentIds]))
    .groupBy(incidentDevices.incidentId, devices.id, devices.label, devices.location);
}

export async function listAssignees(db: DbReader, recipientId: string): Promise<Array<{ order: number; name: string }>> {
  const rows = await db
    .select({ order: recipientAssignments.alertPriority, name: users.name })
    .from(recipientAssignments)
    .innerJoin(users, eq(users.id, recipientAssignments.userId))
    .where(and(eq(recipientAssignments.recipientId, recipientId), isNotNull(recipientAssignments.alertPriority)))
    .orderBy(asc(recipientAssignments.alertPriority));
  return rows.flatMap((row) => (row.order === null ? [] : [{ order: row.order, name: row.name }]));
}

/** 목록 한 쪽의 119(모의) 접수 기록. 사건당 한 건(`emergency_calls_incident_id_key`)이고 사건 상태와 상관없이 읽습니다. */
export async function listEmergencyCalls(
  db: DbReader,
  incidentIds: readonly string[],
): Promise<Array<{ incidentId: string; trigger: (typeof emergencyCalls.$inferSelect)["trigger"]; acceptedAt: Date | null }>> {
  if (incidentIds.length === 0) {
    return [];
  }
  return db
    .select({ incidentId: emergencyCalls.incidentId, trigger: emergencyCalls.trigger, acceptedAt: emergencyCalls.acceptedAt })
    .from(emergencyCalls)
    .where(inArray(emergencyCalls.incidentId, [...incidentIds]));
}

export async function findEmergencyCall(
  db: DbReader,
  incidentId: string,
): Promise<{ trigger: (typeof emergencyCalls.$inferSelect)["trigger"]; acceptedAt: Date | null; result: string | null } | null> {
  const [row] = await db
    .select({ trigger: emergencyCalls.trigger, acceptedAt: emergencyCalls.acceptedAt, result: emergencyCalls.result })
    .from(emergencyCalls)
    .where(eq(emergencyCalls.incidentId, incidentId))
    .limit(1);
  return row ?? null;
}

export async function findReport(db: DbReader, incidentId: string): Promise<{ id: string; status: (typeof reports.$inferSelect)["status"]; approvedAt: Date | null } | null> {
  const [row] = await db
    .select({ id: reports.id, status: reports.status, approvedAt: reports.approvedAt })
    .from(reports)
    .where(eq(reports.incidentId, incidentId))
    .limit(1);
  return row ?? null;
}

/** 이 사건에서 1·2차 담당자에게 간 체인 알림(`step`이 1이나 2)의 상태. 보호자 화면의 대응 현황(`GD-020`)에 씁니다. */
export async function listChainNotificationStatuses(db: DbReader, incidentId: string): Promise<(typeof notifications.$inferSelect)["status"][]> {
  const rows = await db
    .select({ status: notifications.status })
    .from(notifications)
    .where(and(eq(notifications.incidentId, incidentId), inArray(notifications.step, [1, 2])));
  return rows.map((row) => row.status);
}

/** 보호자 알림을 처음 읽은 시각. 읽은 기록이 없으면 `null`. */
export async function findGuardianReadAt(db: DbReader, incidentId: string): Promise<Date | null> {
  const [row] = await db
    .select({ readAt: min(notificationEvents.occurredAt).mapWith(notificationEvents.occurredAt) })
    .from(notificationEvents)
    .innerJoin(notifications, eq(notifications.id, notificationEvents.notificationId))
    .where(and(eq(notifications.incidentId, incidentId), eq(notifications.type, "INCIDENT_GUARDIAN"), eq(notificationEvents.status, "READ")));
  return row?.readAt ?? null;
}

export async function findLiveRoom(
  db: DbReader,
  incidentId: string,
): Promise<{ expiresAt: Date; closedAt: Date | null; isVideoEnabled: boolean; extendCount: number } | null> {
  const [row] = await db
    .select({ expiresAt: liveRooms.expiresAt, closedAt: liveRooms.closedAt, isVideoEnabled: liveRooms.isVideoEnabled, extendCount: liveRooms.extendCount })
    .from(liveRooms)
    .where(eq(liveRooms.incidentId, incidentId))
    .limit(1);
  return row ?? null;
}

/**
 * 이 사건에서 호출한 사용자에게 간 체인 알림(`step`이 1이나 2) 가운데 가장 최근 것. 없으면 `null`.
 * 읽기만 하고 알림 행을 잠그지 않습니다. 열람 처리는 `POST /notifications/{id}/events`가 합니다(F-NTF-03).
 */
export async function findMyChainNotification(db: DbReader, incidentId: string, userId: string): Promise<{ id: string; step: 1 | 2 } | null> {
  const [row] = await db
    .select({ id: notifications.id, step: notifications.step })
    .from(notifications)
    .where(
      and(
        eq(notifications.incidentId, incidentId),
        eq(notifications.userId, userId),
        // `registerActionTimer`가 열람을 체인 알림으로 보는 종류와 같게 맞춥니다.
        inArray(notifications.type, ["INCIDENT_STEP", "LYING_CHECK"]),
        inArray(notifications.step, [1, 2]),
      ),
    )
    // 시각이 같으면 높은 단계가 먼저 옵니다.
    .orderBy(desc(notifications.createdAt), desc(notifications.step), desc(notifications.id))
    .limit(1);
  if (!row || (row.step !== 1 && row.step !== 2)) return null;
  return { id: row.id, step: row.step };
}

/**
 * 담당자의 "상태 확인됨"(F-ESC-10)이 남긴 이력이 있는지. 회복 확인 대기의 까닭을 정할 때 씁니다.
 * 가장 최근 회복 이력으로는 정할 수 없습니다. 재통보도 `RECOVERED`를 남기고, 재확인 회복은 `RECHECK`로 남습니다.
 */
export async function hasStateConfirmation(db: DbReader, incidentId: string): Promise<boolean> {
  const rows = await db
    .select({ incidentId: incidentEvents.incidentId })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "UNOBSERVED"), sql`${incidentEvents.detail}->>'reason' = 'STATE_CONFIRMED'`))
    .limit(1);
  return rows.length > 0;
}

/** 복구 뒤 이어 간 사건이면 그 시각(`incident_events`의 `RESUMED` 가운데 가장 나중) */
export async function findResumedAt(db: DbReader, incidentId: string): Promise<Date | null> {
  const [row] = await db
    .select({ at: max(incidentEvents.occurredAt).mapWith(incidentEvents.occurredAt) })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "RESUMED")));
  return row?.at ?? null;
}

export interface ClipRow {
  deviceId: string;
  label: string;
  fps: number;
  startAt: Date;
  frames: unknown;
  schemaVersion: number;
  landmarkModel: string;
}

export async function listClips(db: DbReader, incidentId: string): Promise<ClipRow[]> {
  return db
    .select({
      deviceId: incidentClips.deviceId,
      label: devices.label,
      fps: incidentClips.fps,
      startAt: incidentClips.startAt,
      frames: incidentClips.frames,
      schemaVersion: incidentClips.schemaVersion,
      landmarkModel: incidentClips.landmarkModel,
    })
    .from(incidentClips)
    .innerJoin(devices, eq(devices.id, incidentClips.deviceId))
    .where(eq(incidentClips.incidentId, incidentId))
    .orderBy(asc(incidentClips.createdAt));
}

export async function listDetectingDeviceIds(db: DbReader, incidentId: string): Promise<string[]> {
  const rows = await db.select({ deviceId: incidentDevices.deviceId }).from(incidentDevices).where(eq(incidentDevices.incidentId, incidentId));
  return rows.map((row) => row.deviceId);
}

// ── 연장 ──

/**
 * 열람을 연장합니다. 읽을 때 본 연장 횟수와 같고 사건이 `RESOLVED`일 때만 바꿉니다(조건부 업데이트).
 * 바뀐 행이 없으면 `false`이고, 호출한 쪽은 연장하지 않은 것으로 다룹니다.
 */
export async function extendContactView(
  db: DbReader,
  input: { incidentId: string; expectedExtendCount: number; newUntil: Date; userId: string },
): Promise<boolean> {
  const rows = await db
    .update(incidents)
    .set({
      contactViewUntil: input.newUntil,
      contactViewExtendCount: input.expectedExtendCount + 1,
      contactViewExtendedBy: input.userId,
    })
    .where(
      and(
        eq(incidents.id, input.incidentId),
        eq(incidents.status, "RESOLVED"),
        sql`COALESCE(${incidents.contactViewExtendCount}, 0) = ${input.expectedExtendCount}`,
      ),
    )
    .returning({ id: incidents.id });
  return rows.length === 1;
}

// ── 목록 ──

export interface ListFilter {
  userId: string;
  statuses?: readonly IncidentStatus[];
  type?: IncidentType;
  from?: Date;
  to?: Date;
  recipientId?: string;
  /** 다음 동작(`timer_phase`)이 이 값인 사건만 */
  nextPhase?: EscalationPhase;
  /** 참이면 테스트 사건을 뺍니다 */
  excludeTest: boolean;
}

/** 거르기 조건 가운데 호출한 사람과 상관없는 것 */
function filterConditions(filter: Omit<ListFilter, "userId">): SQL[] {
  const conditions: SQL[] = [];
  if (filter.statuses && filter.statuses.length > 0) conditions.push(inArray(incidents.status, [...filter.statuses]));
  if (filter.type) conditions.push(eq(incidents.type, filter.type));
  if (filter.from) conditions.push(gte(incidents.detectedAt, filter.from));
  if (filter.to) conditions.push(lt(incidents.detectedAt, filter.to));
  if (filter.recipientId) conditions.push(eq(incidents.recipientId, filter.recipientId));
  if (filter.nextPhase) conditions.push(eq(incidents.timerPhase, filter.nextPhase));
  if (filter.excludeTest) conditions.push(eq(incidents.isTest, false));
  return conditions;
}

export interface CandidateRow {
  id: string;
  recipientId: string;
  status: IncidentStatus;
  type: IncidentType;
  detectedAt: Date;
  timerPhase: IncidentRow["timerPhase"];
  timerDueAt: Date | null;
  contactViewUntil: Date | null;
  contactViewExtendCount: number | null;
  contactViewExtendedBy: string | null;
  alertPriority: number | null;
}

/**
 * 호출한 담당자에게 배정된 대상자의 사건만 읽습니다(어떤 거르기에서도 배정 밖의 사건은 읽지 않습니다).
 * 정렬 키가 읽는 시각의 열람 범위에 따라 달라지므로 쪽을 자르는 것은 서비스가 합니다. 여기서는 키에 필요한 칸만 읽습니다.
 */
export async function listCandidates(db: DbReader, filter: ListFilter): Promise<CandidateRow[]> {
  const conditions: SQL[] = [eq(recipientAssignments.userId, filter.userId), ...filterConditions(filter)];
  return db
    .select({
      id: incidents.id,
      recipientId: incidents.recipientId,
      status: incidents.status,
      type: incidents.type,
      detectedAt: incidents.detectedAt,
      timerPhase: incidents.timerPhase,
      timerDueAt: incidents.timerDueAt,
      contactViewUntil: incidents.contactViewUntil,
      contactViewExtendCount: incidents.contactViewExtendCount,
      contactViewExtendedBy: incidents.contactViewExtendedBy,
      alertPriority: recipientAssignments.alertPriority,
    })
    .from(incidents)
    .innerJoin(recipientAssignments, eq(recipientAssignments.recipientId, incidents.recipientId))
    .where(and(...conditions))
    .orderBy(desc(incidents.detectedAt), desc(incidents.id));
}

/**
 * 관리자의 기관(`users.agency_id`). 기관이 없는 관리자는 `null`이고 모든 기관을 봅니다(가입 승인 목록과 같은 규칙).
 * 사용자 행이 없으면 "기관 없음"으로 보지 않고 거부합니다(403 `AUTH_ROLE_FORBIDDEN`).
 */
export async function requireAdminAgencyId(db: DbReader, userId: string): Promise<string | null> {
  const [row] = await db.select({ agencyId: users.agencyId }).from(users).where(eq(users.id, userId)).limit(1);
  if (!row) throw appErrorOf("AUTH_ROLE_FORBIDDEN");
  return row.agencyId;
}

/** 관리자 목록의 묶음: 진행 중 0, 끝난 사건 1 */
const adminSection = sql<number>`case when ${inArray(incidents.status, [...OPEN_INCIDENT_STATUSES])} then 0 else 1 end`;

export interface AdminPageCursor {
  section: 0 | 1;
  /** 감지 시각(마이크로초까지, `detectedAtKey`) */
  detectedAt: string;
  id: string;
}

/**
 * 관리자 사건 모니터(`AD-060`, F-ADM-02): 배정과 상관없이 기관의 사건을 읽습니다. `agencyId`가 `null`이면 모든 기관입니다.
 * 순서는 진행 중 → 끝난 사건, 그 안에서 감지 최신순입니다. 정렬·커서·`limit`을 DB에서 처리해 한 쪽에 `limit + 1`줄만 읽습니다.
 * 관리자는 배정이 없으므로 `alertPriority`는 `null`입니다. 상세 주소·전화번호 칸은 읽지 않습니다.
 */
export async function listAdminCandidates(
  db: DbReader,
  filter: Omit<ListFilter, "userId"> & { agencyId: string | null; after: AdminPageCursor | null; limit: number },
): Promise<Array<CandidateRow & { section: number; detectedAtKey: string }>> {
  const conditions = filterConditions(filter);
  if (filter.agencyId !== null) conditions.push(eq(recipients.agencyId, filter.agencyId));
  if (filter.after) {
    const { section, detectedAt, id } = filter.after;
    conditions.push(sql`(${adminSection} > ${section} or (${adminSection} = ${section} and (${incidents.detectedAt}, ${incidents.id}) < (${detectedAt}::timestamptz, ${id}::uuid)))`);
  }
  return db
    .select({
      id: incidents.id,
      recipientId: incidents.recipientId,
      status: incidents.status,
      type: incidents.type,
      detectedAt: incidents.detectedAt,
      timerPhase: incidents.timerPhase,
      timerDueAt: incidents.timerDueAt,
      contactViewUntil: incidents.contactViewUntil,
      contactViewExtendCount: incidents.contactViewExtendCount,
      contactViewExtendedBy: incidents.contactViewExtendedBy,
      alertPriority: sql<number | null>`null`,
      section: adminSection,
      detectedAtKey: sql<string>`to_char(${incidents.detectedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(incidents)
    .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
    .where(and(...conditions))
    .orderBy(asc(adminSection), desc(incidents.detectedAt), desc(incidents.id))
    .limit(filter.limit);
}

export interface ListPageRow {
  id: string;
  displayNo: string;
  type: IncidentType;
  status: IncidentStatus;
  isTest: boolean;
  detectedAt: Date;
  recipientId: string;
  recipientName: string;
  currentStep: number | null;
  timerPhase: IncidentRow["timerPhase"];
  timerDueAt: Date | null;
  outcome: IncidentRow["outcome"];
  closeMethod: IncidentRow["closeMethod"];
  /** 모의 낙상의 각본과 누른 관리자(F-ADM-05). 관리자 응답에만 싣습니다(06장 3-11). */
  mockFallScenario: IncidentRow["mockFallScenario"];
  mockFallRequestedBy: IncidentRow["mockFallRequestedBy"];
}

/** 쪽에 들어간 사건의 줄 내용. 상세 주소·전화번호·건강정보 칸은 읽지 않습니다. */
export async function listPageRows(db: DbReader, incidentIds: readonly string[]): Promise<ListPageRow[]> {
  if (incidentIds.length === 0) {
    return [];
  }
  return db
    .select({
      id: incidents.id,
      displayNo: incidents.displayNo,
      type: incidents.type,
      status: incidents.status,
      isTest: incidents.isTest,
      detectedAt: incidents.detectedAt,
      recipientId: incidents.recipientId,
      recipientName: recipients.name,
      currentStep: incidents.currentStep,
      timerPhase: incidents.timerPhase,
      timerDueAt: incidents.timerDueAt,
      outcome: incidents.outcome,
      closeMethod: incidents.closeMethod,
      mockFallScenario: incidents.mockFallScenario,
      mockFallRequestedBy: incidents.mockFallRequestedBy,
    })
    .from(incidents)
    .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
    .where(inArray(incidents.id, [...incidentIds]));
}

// ── 결과 분류 (F-INC-04, 이슈 #160) ──

/**
 * 결과 분류를 조건부로 저장합니다. 사건이 `statuses`(끝난 상태) 가운데 하나일 때만 바꾸고, 바뀐 행이 없으면 `false`입니다.
 * 다시 저장(덮어쓰기)도 받습니다. `outcome_by`·`outcome_at`은 저장한 사람과 DB 시각입니다: 조치 `FALSE_ALARM`의 자동 기록
 * (`outcome_by` = 조치한 사람, `outcome_at` = 조치 시각)과 이 값으로 구분합니다(`clearAutoFalseAlarmOutcome`).
 */
export async function saveOutcome(
  db: DbReader,
  input: {
    incidentId: string;
    statuses: readonly OutcomeClassifiableStatus[];
    outcome: IncidentOutcome;
    falseAlarmReason: FalseAlarmReason | null;
    userId: string;
    at: Date;
  },
): Promise<boolean> {
  const rows = await db
    .update(incidents)
    .set({ outcome: input.outcome, falseAlarmReason: input.falseAlarmReason, outcomeBy: input.userId, outcomeAt: input.at })
    .where(and(eq(incidents.id, input.incidentId), inArray(incidents.status, [...input.statuses])))
    .returning({ id: incidents.id });
  return rows.length === 1;
}

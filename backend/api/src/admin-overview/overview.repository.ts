import type { IncidentStatus } from "@ai-care/contracts";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, eq, exists, gte, inArray, isNotNull, isNull, lt, sql, type SQL } from "drizzle-orm";

// 관리자 개요가 읽는 집계 쿼리 (명세 02 F-ADM-01, 이슈 #191). 숫자만 고르고 이름·전화번호·주소·ID 목록은 읽지 않습니다.
// 기관이 있는 관리자는 자기 기관의 대상자·기기·담당자만 셉니다. 기관이 없으면(`agencyId` null) 전체입니다.
// 시각은 모두 DB 시각(`now()`)으로 잽니다(공통 규약 5-4).

const { devices, incidentEvents, incidents, notifications, recipientAssignments, recipients, users } = schema;

/** 진행 중인 사건의 상태. 계약 `AdminOverviewResponse.incidents.inProgress`의 정의입니다. */
export const IN_PROGRESS_STATUSES = ["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"] as const satisfies readonly IncidentStatus[];

export interface OverviewScope {
  agencyId: string | null;
  includeTest: boolean;
}

export interface TodayRange {
  from: Date;
  to: Date;
  /** 오늘 0시(KST) 전날 `YYYY-MM-DD`. 일일 리포트의 대상 날짜입니다. */
  yesterday: string;
}

const incidentScope = ({ agencyId, includeTest }: OverviewScope): SQL[] => {
  const conditions: SQL[] = [];
  if (agencyId !== null) conditions.push(eq(recipients.agencyId, agencyId));
  if (!includeTest) conditions.push(eq(incidents.isTest, false));
  return conditions;
};

/** DB 시각 기준 한국 시간 오늘 `[0시, 다음 날 0시)`와 어제 날짜. */
export async function readToday(db: DbExecutor): Promise<TodayRange> {
  const result = await db.execute<{ from_at: Date; to_at: Date; yesterday: string }>(sql`
    SELECT
      date_trunc('day', now() AT TIME ZONE 'Asia/Seoul') AT TIME ZONE 'Asia/Seoul' AS from_at,
      (date_trunc('day', now() AT TIME ZONE 'Asia/Seoul') + interval '1 day') AT TIME ZONE 'Asia/Seoul' AS to_at,
      to_char(date_trunc('day', now() AT TIME ZONE 'Asia/Seoul') - interval '1 day', 'YYYY-MM-DD') AS yesterday`);
  const row = result.rows[0]!;
  return { from: new Date(row.from_at), to: new Date(row.to_at), yesterday: row.yesterday };
}

/** 오늘 감지한 사건 수, 상태별. */
export async function countTodayByStatus(db: DbExecutor, scope: OverviewScope, today: TodayRange): Promise<Map<string, number>> {
  const rows = await db
    .select({ status: incidents.status, count: sql<number>`count(*)::int` })
    .from(incidents)
    .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
    .where(and(gte(incidents.detectedAt, today.from), lt(incidents.detectedAt, today.to), ...incidentScope(scope)))
    .groupBy(incidents.status);
  return new Map(rows.map((row) => [row.status, row.count]));
}

/** 오늘 감지한 사건 가운데 복구 뒤 이어 간(`RESUMED` 이력이 있는) 사건 수. */
export async function countTodayResumed(db: DbExecutor, scope: OverviewScope, today: TodayRange): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(incidents)
    .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
    .where(
      and(
        gte(incidents.detectedAt, today.from),
        lt(incidents.detectedAt, today.to),
        exists(db.select({ one: sql`1` }).from(incidentEvents).where(and(eq(incidentEvents.incidentId, incidents.id), eq(incidentEvents.kind, "RESUMED")))),
        ...incidentScope(scope),
      ),
    );
  return row?.count ?? 0;
}

/**
 * 지금 진행 중인 사건 수와, 그 가운데 다음 동작의 마감 시각이 지난 사건 수(오늘 감지 여부와 상관없음).
 * 119 전환 사건은 마감이 지난 수에서 뺍니다(명세 부록 B 377번). 접수 재시도(`CALL_RETRY`)·취소 유예(`HELP_GRACE`) 타이머가 남아 있을 수 있어 상태로 거릅니다.
 */
export async function countInProgress(db: DbExecutor, scope: OverviewScope): Promise<{ inProgress: number; overdue: number }> {
  const [row] = await db
    .select({
      inProgress: sql<number>`count(*)::int`,
      overdue: sql<number>`(count(*) FILTER (WHERE ${incidents.status} <> 'ESCALATED_119' AND ${incidents.timerDueAt} IS NOT NULL AND ${incidents.timerDueAt} < now()))::int`,
    })
    .from(incidents)
    .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
    .where(and(inArray(incidents.status, [...IN_PROGRESS_STATUSES]), ...incidentScope(scope)));
  return { inProgress: row?.inProgress ?? 0, overdue: row?.overdue ?? 0 };
}

/** 오늘 감지한 사건의 알림 가운데 발송에 실패한(`FAILED`) 수. */
export async function countTodayFailedPush(db: DbExecutor, scope: OverviewScope, today: TodayRange): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(notifications)
    .innerJoin(incidents, eq(incidents.id, notifications.incidentId))
    .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
    .where(and(eq(notifications.status, "FAILED"), gte(incidents.detectedAt, today.from), lt(incidents.detectedAt, today.to), ...incidentScope(scope)));
  return row?.count ?? 0;
}

/**
 * 쓰는 중(`ACTIVE`)인 기기의 온라인·끊김 수. 끊김은 마지막 heartbeat가 없거나 `offlineThresholdSec`보다 오래된 기기입니다.
 * 기기 목록(`AD-050`)·대시보드(`loadDashboardSummary`)와 같은 기준입니다. `offline_since`로 세면 heartbeat를 한 번도 보내지 않은 기기와
 * 끊김 점검이 아직 기록하지 않은 기기가 온라인에 들어가 화면마다 수가 달랐습니다(#1054).
 */
export async function countDevices(db: DbExecutor, agencyId: string | null, offlineThresholdSec: number): Promise<{ online: number; offline: number }> {
  const stale = sql`(${devices.lastHeartbeatAt} IS NULL OR ${devices.lastHeartbeatAt} <= now() - make_interval(secs => ${offlineThresholdSec}::int))`;
  const conditions: SQL[] = [eq(devices.status, "ACTIVE")];
  if (agencyId !== null) conditions.push(eq(recipients.agencyId, agencyId));
  const [row] = await db
    .select({
      online: sql<number>`(count(*) FILTER (WHERE NOT ${stale}))::int`,
      offline: sql<number>`(count(*) FILTER (WHERE ${stale}))::int`,
    })
    .from(devices)
    .innerJoin(recipients, eq(recipients.id, devices.recipientId))
    .where(and(...conditions));
  return { online: row?.online ?? 0, offline: row?.offline ?? 0 };
}

/** 승인 대기(`PENDING`) 가입 수. 가입 승인 목록과 같은 기관 규칙입니다. */
export async function countPendingSignups(db: DbExecutor, agencyId: string | null): Promise<number> {
  const conditions: SQL[] = [eq(users.status, "PENDING")];
  if (agencyId !== null) conditions.push(eq(users.agencyId, agencyId));
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(users)
    .where(and(...conditions));
  return row?.count ?? 0;
}

export interface AssigneeRow {
  userId: string;
  isInactive: boolean;
}

/**
 * 운영 중인 대상자의 1·2차 담당자(사용 중 계정, 사람마다 한 번). `isInactive`는 마지막 접속이 `inactiveDay`일을 넘었거나
 * 접속한 적이 없는 경우입니다(F-AUTH-06 6번).
 */
export async function listPrimaryAssignees(db: DbExecutor, agencyId: string | null, inactiveDay: number): Promise<AssigneeRow[]> {
  const conditions: SQL[] = [
    isNotNull(recipientAssignments.alertPriority),
    eq(users.status, "ACTIVE"),
    eq(recipients.status, "ACTIVE"),
    isNull(recipients.deletedAt),
  ];
  if (agencyId !== null) conditions.push(eq(recipients.agencyId, agencyId));
  const rows = await db
    .select({
      userId: users.id,
      isInactive: sql<boolean>`bool_and(${users.lastSeenAt} IS NULL OR ${users.lastSeenAt} < now() - make_interval(days => ${inactiveDay}::int))`,
    })
    .from(recipientAssignments)
    .innerJoin(users, eq(users.id, recipientAssignments.userId))
    .innerJoin(recipients, eq(recipients.id, recipientAssignments.recipientId))
    .where(and(...conditions))
    .groupBy(users.id);
  return rows;
}

/** 일일 리포트 대상 날짜의 대상자 수(운영 중, 그 날이 끝나기 전에 등록)와 보고서를 만든 수. */
export async function countDailyReports(db: DbExecutor, agencyId: string | null, today: TodayRange): Promise<{ total: number; created: number }> {
  const conditions: SQL[] = [eq(recipients.status, "ACTIVE"), isNull(recipients.deletedAt), lt(recipients.createdAt, today.from)];
  if (agencyId !== null) conditions.push(eq(recipients.agencyId, agencyId));
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      // 한 표만 읽는 쿼리에서 drizzle은 칼럼 앞의 표 이름을 빼므로, 안쪽 쿼리의 칼럼은 별칭을 붙여 직접 씁니다.
      created: sql<number>`(count(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM reports r WHERE r.recipient_id = recipients.id AND r.type = 'DAILY' AND r.report_date = ${today.yesterday}::date
      )))::int`,
    })
    .from(recipients)
    .where(and(...conditions));
  return { total: row?.total ?? 0, created: row?.created ?? 0 };
}

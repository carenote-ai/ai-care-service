import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, asc, eq, gt, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { isVisitFlagged, type DeviceCounts } from "./dashboard.rules.js";
import type { ListScope, RecipientRow } from "./recipients.repository.js";

// 대상자 대시보드(`GET /recipients?view=dashboard`)가 읽는 쿼리 (이슈 #289). 시각은 DB 시각(`now()`)으로 잽니다.
// 대상자 표에서는 줄에 필요한 `id`·대상자 번호·이름만 읽습니다. 상세 주소·전화번호·비상연락망·건강정보 칼럼은 읽지 않습니다.

const { CLOSED_INCIDENT_STATUSES, devices, incidents, recipientAssignments, recipients, reports, visitLogs } = schema;

export interface DashboardRecipientRow {
  id: string;
  recipientCode: string;
  name: string;
}

/** 대시보드에 올릴 대상자(대상자 번호 순). 담당자는 배정된 대상자만, 관리자는 전체입니다. `limit + 1`개를 읽어 다음 쪽이 있는지 알립니다. */
export async function listDashboardRecipients(
  db: DbExecutor,
  options: { scope: ListScope; status: RecipientRow["status"]; afterCode?: string; limit: number },
): Promise<DashboardRecipientRow[]> {
  const { scope, status, afterCode, limit } = options;
  return db
    .select({ id: recipients.id, recipientCode: recipients.recipientCode, name: recipients.name })
    .from(recipients)
    .where(
      and(
        isNull(recipients.deletedAt),
        eq(recipients.status, status),
        afterCode ? gt(recipients.recipientCode, afterCode) : undefined,
        scope.role === "ADMIN"
          ? undefined
          : sql`exists (select 1 from ${recipientAssignments} ra where ra.recipient_id = ${recipients.id} and ra.user_id = ${scope.userId})`,
      ),
    )
    .orderBy(asc(recipients.recipientCode))
    .limit(limit + 1);
}

export interface DeviceSummaryRow extends DeviceCounts {
  recipientId: string;
  lastMotionAt: Date | null;
}

/**
 * 대상자별 기기 수. 폐기되지 않은(`ACTIVE`) 기기만 셉니다.
 * 끊김은 마지막 heartbeat가 `offlineThresholdSec`초보다 오래됐거나 첫 heartbeat 전인 기기입니다(`countOnlineDevices`의 반대).
 * 최근 활동 시각은 기기별 `last_motion_at` 중 가장 최근 값입니다(명세 02 F-DEV-04).
 */
export async function loadDeviceSummaries(db: DbExecutor, recipientIds: readonly string[], offlineThresholdSec: number): Promise<DeviceSummaryRow[]> {
  if (recipientIds.length === 0) {
    return [];
  }
  const rows = await db
    .select({
      recipientId: devices.recipientId,
      total: sql<number>`count(*)::int`,
      offline: sql<number>`(count(*) filter (where ${devices.lastHeartbeatAt} is null or ${devices.lastHeartbeatAt} <= now() - make_interval(secs => ${offlineThresholdSec}::int)))::int`,
      tooDark: sql<number>`(count(*) filter (where ${devices.isTooDark}))::int`,
      lastMotionAt: sql<Date | string | null>`max(${devices.lastMotionAt})`,
    })
    .from(devices)
    .where(and(inArray(devices.recipientId, [...recipientIds]), eq(devices.status, "ACTIVE")))
    .groupBy(devices.recipientId);
  return rows.map((row) => ({ ...row, lastMotionAt: row.lastMotionAt === null ? null : new Date(row.lastMotionAt) }));
}

export interface OpenIncidentRow {
  id: string;
  recipientId: string;
  type: (typeof incidents.$inferSelect)["type"];
  status: (typeof incidents.$inferSelect)["status"];
  timerPhase: (typeof incidents.$inferSelect)["timerPhase"];
  detectedAt: Date;
}

/** 끝나지 않은 사건(`RESOLVED`·`DISMISSED`가 아닌 것) 전부. 테스트 사건도 포함합니다(홈의 사건 카드와 같은 범위). */
export async function loadOpenIncidents(db: DbExecutor, recipientIds: readonly string[]): Promise<OpenIncidentRow[]> {
  if (recipientIds.length === 0) {
    return [];
  }
  return db
    .select({ id: incidents.id, recipientId: incidents.recipientId, type: incidents.type, status: incidents.status, timerPhase: incidents.timerPhase, detectedAt: incidents.detectedAt })
    .from(incidents)
    .where(and(inArray(incidents.recipientId, [...recipientIds]), notInArray(incidents.status, [...CLOSED_INCIDENT_STATUSES])));
}

export interface VisitTodaySets {
  /** 오늘 확정한 안부확인 기록이 있는 대상자 */
  visited: Set<string>;
  /** 그 기록 가운데 하나라도 규칙 알림(위기 언급·미수신 2회 이상·음성 이상, `isVisitFlagged`)에 걸리는 대상자 (#161) */
  flagged: Set<string>;
}

/**
 * 오늘(한국 시간) 확정한(`CONFIRMED`) 안부확인 기록. 작성 중·취소·교체된 기록은 입력한 것으로 보지 않습니다.
 * 규칙 알림은 #187의 알림 발송과 관계없이 이 기록의 값으로 계산합니다(이슈 #161). 규칙 알림에 쓰는 세 칼럼만 읽습니다.
 */
export async function loadVisitLogsToday(db: DbExecutor, recipientIds: readonly string[]): Promise<VisitTodaySets> {
  const sets: VisitTodaySets = { visited: new Set(), flagged: new Set() };
  if (recipientIds.length === 0) {
    return sets;
  }
  const rows = await db
    .select({ recipientId: visitLogs.recipientId, emotion: visitLogs.emotion, missedCallCount: visitLogs.missedCallCount, voiceAbnormality: visitLogs.voiceAbnormality })
    .from(visitLogs)
    .where(and(inArray(visitLogs.recipientId, [...recipientIds]), eq(visitLogs.status, "CONFIRMED"), sql`${visitLogs.visitDate} = (now() at time zone 'Asia/Seoul')::date`));
  for (const row of rows) {
    sets.visited.add(row.recipientId);
    if (isVisitFlagged(row)) {
      sets.flagged.add(row.recipientId);
    }
  }
  return sets;
}

/**
 * 대시보드 상단 요약(명세 06장 8-4 `meta.summary`, F-MON-01 4번). 카드와 같은 범위(지워지지 않고 `status`가 같은, 담당자는 배정된 대상자)를
 * 쪽과 관계없이 모두 셉니다.
 * - `activeIncidents`: 끝나지 않은 낙상·도움 요청 사건(회복 확인 대기·119 전환 포함). 누움 확인 요청은 `lyingChecks`로 따로 셉니다(홈 요약과 같은 기준).
 * - `lyingChecks`: 끝나지 않은 누움 확인 요청(`LYING_LONG`) 사건
 * - `pendingReports`: 검토 대기(`PENDING_REVIEW`) 보고서
 * - `offlineDevices`: 끊긴 기기 수(`loadDeviceSummaries`의 끊김과 같은 기준)
 */
export async function loadDashboardSummary(
  db: DbExecutor,
  options: { scope: ListScope; status: RecipientRow["status"]; offlineThresholdSec: number },
): Promise<DashboardSummaryCounts> {
  const { scope, status, offlineThresholdSec } = options;
  const inScope = sql`(select r.id from ${recipients} r where r.deleted_at is null and r.status = ${status}${
    scope.role === "ADMIN" ? sql`` : sql` and exists (select 1 from ${recipientAssignments} ra where ra.recipient_id = r.id and ra.user_id = ${scope.userId})`
  })`;
  const closed = sql.join(
    CLOSED_INCIDENT_STATUSES.map((value) => sql`${value}`),
    sql`, `,
  );
  const result = await db.execute<DashboardSummaryCounts>(sql`
    select
      (select count(*)::int from ${incidents} i where i.recipient_id in ${inScope} and i.type <> 'LYING_LONG' and i.status not in (${closed})) as "activeIncidents",
      (select count(*)::int from ${incidents} i where i.recipient_id in ${inScope} and i.type = 'LYING_LONG' and i.status not in (${closed})) as "lyingChecks",
      (select count(*)::int from ${reports} p where p.recipient_id in ${inScope} and p.status = 'PENDING_REVIEW') as "pendingReports",
      (select count(*)::int from ${devices} d where d.recipient_id in ${inScope} and d.status = 'ACTIVE'
        and (d.last_heartbeat_at is null or d.last_heartbeat_at <= now() - make_interval(secs => ${offlineThresholdSec}::int))) as "offlineDevices"
  `);
  const row = result.rows[0];
  return {
    activeIncidents: row?.activeIncidents ?? 0,
    lyingChecks: row?.lyingChecks ?? 0,
    pendingReports: row?.pendingReports ?? 0,
    offlineDevices: row?.offlineDevices ?? 0,
  };
}

// 인터페이스가 아니라 타입 별칭이라 `db.execute`의 행 타입(`Record<string, unknown>`)과 contracts `DashboardSummary`에 맞습니다.
export type DashboardSummaryCounts = {
  activeIncidents: number;
  lyingChecks: number;
  pendingReports: number;
  offlineDevices: number;
};

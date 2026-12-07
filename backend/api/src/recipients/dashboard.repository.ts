import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, asc, eq, gt, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { DeviceCounts } from "./dashboard.rules.js";
import type { ListScope, RecipientRow } from "./recipients.repository.js";

// 대상자 대시보드(`GET /recipients?view=dashboard`)가 읽는 쿼리 (이슈 #289). 시각은 DB 시각(`now()`)으로 잽니다.
// 대상자 표에서는 줄에 필요한 `id`·대상자 번호·이름만 읽습니다. 상세 주소·전화번호·비상연락망·건강정보 칼럼은 읽지 않습니다.

const { CLOSED_INCIDENT_STATUSES, devices, incidents, recipientAssignments, recipients, visitLogs } = schema;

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

/** 오늘(한국 시간) 확정한(`CONFIRMED`) 안부확인 기록이 있는 대상자. 작성 중·취소·교체된 기록은 입력한 것으로 보지 않습니다. */
export async function loadRecipientsWithVisitLogToday(db: DbExecutor, recipientIds: readonly string[]): Promise<Set<string>> {
  if (recipientIds.length === 0) {
    return new Set();
  }
  const rows = await db
    .select({ recipientId: visitLogs.recipientId })
    .from(visitLogs)
    .where(and(inArray(visitLogs.recipientId, [...recipientIds]), eq(visitLogs.status, "CONFIRMED"), sql`${visitLogs.visitDate} = (now() at time zone 'Asia/Seoul')::date`))
    .groupBy(visitLogs.recipientId);
  return new Set(rows.map((row) => row.recipientId));
}

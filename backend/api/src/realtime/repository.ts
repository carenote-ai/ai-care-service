import type { Role } from "@ai-care/contracts";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq, gte, isNull, notInArray, or, sql } from "drizzle-orm";

// 실시간 기능(#101)이 읽고 쓰는 쿼리. 사건 열람 권한은 #130·#82의 공통 함수가 생기기 전까지 배정·보호자 표를 직접 읽습니다(#100과 같은 임시 방식, 12/10 통합 때 교체).

const { CLOSED_INCIDENT_STATUSES, devices, guardians, incidents, recipientAssignments } = schema;

/**
 * 이 사용자가 대상자의 사건을 볼 수 있는지(명세 06장 2-4 `GET /incidents` 권한: 담당자·보호자·관리자).
 * 담당자 = 그 대상자에 배정된 생활지원사·사회복지사, 보호자 = 연결 중인 보호자, 관리자 = 시스템 운영 팀이라 모두. 대상자 폰은 사용자 연결을 쓰지 않습니다.
 */
export async function canViewRecipient(db: DbExecutor, user: { userId: string; role: Role }, recipientId: string): Promise<boolean> {
  switch (user.role) {
    case "ADMIN":
      return true;
    case "CARE_WORKER":
    case "SOCIAL_WORKER": {
      const rows = await db
        .select({ id: recipientAssignments.id })
        .from(recipientAssignments)
        .where(and(eq(recipientAssignments.recipientId, recipientId), eq(recipientAssignments.userId, user.userId)))
        .limit(1);
      return rows.length > 0;
    }
    case "GUARDIAN": {
      const rows = await db
        .select({ id: guardians.id })
        .from(guardians)
        .where(and(eq(guardians.recipientId, recipientId), eq(guardians.userId, user.userId), isNull(guardians.unlinkedAt)))
        .limit(1);
      return rows.length > 0;
    }
    default:
      return false;
  }
}

/** 대상자의 사용 중인 감지 기기(폐기되지 않은 것) */
export async function findRecipientDevices(db: DbExecutor, recipientId: string) {
  return db
    .select({ id: devices.id, fcmToken: devices.fcmToken })
    .from(devices)
    .where(and(eq(devices.recipientId, recipientId), eq(devices.status, "ACTIVE"), isNull(devices.revokedAt)))
    .orderBy(devices.createdAt, devices.id);
}

export interface IncidentModeRow {
  id: string;
  recipientId: string;
  status: string;
  recheckRequestId: string | null;
  recheckLastSeq: number | null;
  recheckResult: string | null;
  recoveredAt: Date | null;
  traceId: string;
  /** 다음 동작. 닫은 뒤 확인·출동 확인(#135)의 사건 모드 유지에 씁니다. */
  timerPhase: string | null;
  /** 119 보류 사유. 출동 확인 끝의 보류(`DISPATCH_NO_REPLY`)는 끝난 사건이어도 재확인을 받습니다(#135). */
  callHoldReason: string | null;
}

/** 재확인 좌표를 받을 사건인지: 끝나지 않은 사건, 또는 출동 확인 끝의 119 보류·재확인 중인 `RESOLVED` 사건(명세 F-INC-11 3·4번, #135). */
export function isRecheckOpenIncident(incident: { status: string; callHoldReason: string | null }): boolean {
  if (incident.status !== "RESOLVED" && incident.status !== "DISMISSED") {
    return true;
  }
  return incident.status === "RESOLVED" && incident.callHoldReason === "DISPATCH_NO_REPLY";
}

export async function findIncident(db: DbExecutor, incidentId: string): Promise<IncidentModeRow | null> {
  const [row] = await db
    .select({
      id: incidents.id,
      recipientId: incidents.recipientId,
      status: incidents.status,
      recheckRequestId: incidents.recheckRequestId,
      recheckLastSeq: incidents.recheckLastSeq,
      recheckResult: incidents.recheckResult,
      recoveredAt: incidents.recoveredAt,
      traceId: incidents.traceId,
      timerPhase: incidents.timerPhase,
      callHoldReason: incidents.callHoldReason,
    })
    .from(incidents)
    .where(eq(incidents.id, incidentId))
    .limit(1);
  return row ?? null;
}

/** 사건 행을 잠그고 읽습니다(잠금 순서: 대상자 → 사건 행 → 날짜. 이 함수는 사건 행만 잡습니다). */
export async function lockIncident(tx: DbExecutor, incidentId: string): Promise<IncidentModeRow | null> {
  const [row] = await tx
    .select({
      id: incidents.id,
      recipientId: incidents.recipientId,
      status: incidents.status,
      recheckRequestId: incidents.recheckRequestId,
      recheckLastSeq: incidents.recheckLastSeq,
      recheckResult: incidents.recheckResult,
      recoveredAt: incidents.recoveredAt,
      traceId: incidents.traceId,
      timerPhase: incidents.timerPhase,
      callHoldReason: incidents.callHoldReason,
    })
    .from(incidents)
    .where(eq(incidents.id, incidentId))
    .limit(1)
    .for("update");
  return row ?? null;
}

/** 사건 모드를 유지할 수 있는 사건 후보: 아직 안 끝난 사건과 `closedSince` 뒤에 끝난 사건. 최근 것부터. */
export async function findModeCandidates(db: DbExecutor, recipientId: string, closedSince: Date) {
  return db
    .select({
      id: incidents.id,
      recipientId: incidents.recipientId,
      status: incidents.status,
      recheckRequestId: incidents.recheckRequestId,
      recheckResult: incidents.recheckResult,
      timerPhase: incidents.timerPhase,
      callHoldReason: incidents.callHoldReason,
    })
    .from(incidents)
    .where(
      and(
        eq(incidents.recipientId, recipientId),
        or(notInArray(incidents.status, [...CLOSED_INCIDENT_STATUSES]), gte(incidents.closedAt, closedSince)),
      ),
    )
    .orderBy(desc(incidents.receivedAt), desc(incidents.id));
}

export async function hasRecoveryPending(db: DbExecutor, recipientId: string): Promise<boolean> {
  const rows = await db
    .select({ id: incidents.id })
    .from(incidents)
    .where(and(eq(incidents.recipientId, recipientId), eq(incidents.status, "RECOVERY_PENDING")))
    .limit(1);
  return rows.length > 0;
}

/**
 * 재확인 요청 번호를 새로 둡니다(순번은 처음부터). 끝난 사건에는 두지 않습니다.
 * `expectedCurrent`가 있으면 그 번호일 때만 바꿔서, 같은 번호를 두고 거부가 동시에 여러 번 나도 새 요청은 하나만 나갑니다.
 */
export async function setRecheckRequest(db: DbExecutor, incidentId: string, requestId: string, expectedCurrent?: string): Promise<{ previous: string | null } | null> {
  // 출동 확인 끝의 119 보류·재확인(#135)은 `RESOLVED` 사건에도 새 요청을 둡니다.
  const open = or(notInArray(incidents.status, [...CLOSED_INCIDENT_STATUSES]), and(eq(incidents.status, "RESOLVED"), eq(incidents.callHoldReason, "DISPATCH_NO_REPLY")));
  const where =
    expectedCurrent === undefined
      ? and(eq(incidents.id, incidentId), open)
      : and(eq(incidents.id, incidentId), open, eq(incidents.recheckRequestId, expectedCurrent));
  const [before] = await db.select({ previous: incidents.recheckRequestId }).from(incidents).where(eq(incidents.id, incidentId)).limit(1);
  const rows = await db.update(incidents).set({ recheckRequestId: requestId, recheckLastSeq: null }).where(where).returning({ id: incidents.id });
  return rows.length > 0 ? { previous: before?.previous ?? null } : null;
}

/**
 * 검사를 통과한 재확인 좌표의 순번을 사건에 남깁니다(07장 `recheck_last_seq` "마지막으로 받은 순번"). 요청 번호가 그대로일 때만 씁니다.
 * 순번이 늘어나는지는 카메라마다 다르므로 여기서 보지 않고 Redis에서 카메라별로 봅니다(`advanceDeviceRecheckSeq`).
 * 그사이 새 요청이 나가 바뀐 행이 없으면 false.
 */
export async function recordRecheckSeq(db: DbExecutor, incidentId: string, requestId: string, seq: number): Promise<boolean> {
  const rows = await db
    .update(incidents)
    .set({ recheckLastSeq: seq })
    .where(and(eq(incidents.id, incidentId), eq(incidents.recheckRequestId, requestId)))
    .returning({ id: incidents.id });
  return rows.length > 0;
}

/** 이 사건의 사건 모드 이력 중 가장 나중 것 */
export async function lastModeEventKind(tx: DbExecutor, incidentId: string): Promise<"MODE_STARTED" | "MODE_STOPPED" | null> {
  const result = await tx.execute<{ kind: "MODE_STARTED" | "MODE_STOPPED" }>(sql`
    SELECT kind FROM incident_events
    WHERE incident_id = ${incidentId} AND kind IN ('MODE_STARTED', 'MODE_STOPPED')
    ORDER BY occurred_at DESC, created_at DESC, id DESC
    LIMIT 1`);
  return result.rows[0]?.kind ?? null;
}

export async function dbNow(db: DbExecutor): Promise<Date> {
  const result = await db.execute<{ now: Date | string }>(sql`SELECT now() AS now`);
  return new Date(result.rows[0]!.now);
}

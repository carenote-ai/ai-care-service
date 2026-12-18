import type { ActionType, CloseMethod, IncidentStatus } from "@ai-care/contracts";
import { schema } from "@ai-care/shared/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbReader } from "./incidents.repository.js";

// 조치 기록이 읽고 쓰는 쿼리 (이슈 #108). 호출하는 쪽이 사건 행을 `FOR UPDATE`로 잠근 트랜잭션 안에서 부릅니다.

const { incidentActions, incidents, notificationEvents, notifications } = schema;

/** 지금 시각(DB). 트랜잭션 시작 시각이 아니라 이 쿼리를 실행한 시각입니다: 사건 행 잠금을 기다린 뒤에 저장하는 조치가 앞선 조치보다 이르게 기록되지 않게 합니다. */
export async function dbClock(db: DbReader): Promise<Date> {
  const result = await db.execute<{ now: string | Date }>(sql`select clock_timestamp() as now`);
  return new Date(result.rows[0]!.now);
}

export interface StoredAction {
  id: string;
  incidentId: string;
  userId: string;
  actionType: ActionType;
  actedAt: Date;
}

/** 같은 요청 ID로 이미 저장한 조치. 요청 ID는 사건과 상관없이 전체에서 유일합니다(`incident_actions_client_request_id_key`). */
export async function findActionByRequestId(db: DbReader, clientRequestId: string): Promise<StoredAction | null> {
  const [row] = await db
    .select({ id: incidentActions.id, incidentId: incidentActions.incidentId, userId: incidentActions.userId, actionType: incidentActions.actionType, actedAt: incidentActions.actedAt })
    .from(incidentActions)
    .where(eq(incidentActions.clientRequestId, clientRequestId))
    .limit(1);
  return row ?? null;
}

export async function insertAction(
  db: DbReader,
  input: { incidentId: string; userId: string; actionType: ActionType; /** 사건을 끝내지 않는 조치(`ESCALATE_CHAIN`)는 null */ closeMethod: CloseMethod | null; memo: string | null; clientRequestId: string; actedAt: Date },
): Promise<StoredAction> {
  const [row] = await db
    .insert(incidentActions)
    .values({
      incidentId: input.incidentId,
      userId: input.userId,
      actionType: input.actionType,
      closeMethod: input.closeMethod,
      memo: input.memo,
      clientRequestId: input.clientRequestId,
      actedAt: input.actedAt,
    })
    .returning({ id: incidentActions.id, incidentId: incidentActions.incidentId, userId: incidentActions.userId, actionType: incidentActions.actionType, actedAt: incidentActions.actedAt });
  if (!row) {
    throw new Error("조치를 저장하지 못했습니다");
  }
  return row;
}

export interface IncidentChange {
  incidentId: string;
  /** 읽을 때 본 상태. 이 상태일 때만 바꿉니다(조건부 업데이트). */
  expectedStatus: IncidentStatus;
  nextStatus: "RESOLVED" | "DISMISSED";
  closeMethod: CloseMethod;
  /** 끝난 시각·끝낸 사람·종료 수단을 채웁니다 */
  recordsClose: { at: Date; by: string } | null;
  /** 체인을 멈춥니다(다음 동작·마감 비움, `chain_stopped_at`) */
  stopsChainAt: Date | null;
  /** 결과 분류를 오탐으로 채움 */
  fillsFalseAlarmOutcome: { at: Date; by: string } | null;
}

/** 사건 상태를 조건부로 바꿉니다. 바뀐 행이 없으면 `false`입니다(그 사이 다른 처리가 상태를 바꿈). */
export async function changeIncident(db: DbReader, change: IncidentChange): Promise<boolean> {
  const rows = await db
    .update(incidents)
    .set({
      status: change.nextStatus,
      closeMethod: change.closeMethod,
      ...(change.recordsClose ? { closedAt: change.recordsClose.at, closedBy: change.recordsClose.by } : {}),
      ...(change.stopsChainAt ? { chainStoppedAt: change.stopsChainAt, timerPhase: null, timerDueAt: null } : {}),
      ...(change.fillsFalseAlarmOutcome
        ? { outcome: "FALSE_ALARM" as const, outcomeBy: change.fillsFalseAlarmOutcome.by, outcomeAt: change.fillsFalseAlarmOutcome.at }
        : {}),
    })
    .where(and(eq(incidents.id, change.incidentId), eq(incidents.status, change.expectedStatus)))
    .returning({ id: incidents.id });
  return rows.length === 1;
}

/**
 * 오탐 조치로 자동 기록했던 결과 분류를 비웁니다. 사유(`false_alarm_reason`)를 사람이 고른 뒤라면 그대로 둡니다.
 * 사람이 결과 분류 API(`PUT /incidents/{id}/outcome`, #160)로 저장한 값도 그대로 둡니다: 자동 기록은 `outcome_by`·`outcome_at`이
 * 그 사건의 `FALSE_ALARM` 조치(조치한 사람·조치 시각)와 같고, 사람이 저장한 값은 저장한 때의 DB 시각이라 어떤 조치 시각과도 같지 않습니다.
 * 같은 트랜잭션에서 `changeIncident` 다음에 부릅니다.
 */
export async function clearAutoFalseAlarmOutcome(db: DbReader, incidentId: string): Promise<void> {
  await db
    .update(incidents)
    .set({ outcome: null, outcomeBy: null, outcomeAt: null })
    .where(
      and(
        eq(incidents.id, incidentId),
        eq(incidents.outcome, "FALSE_ALARM"),
        sql`${incidents.falseAlarmReason} IS NULL`,
        sql`exists (select 1 from ${incidentActions} where ${incidentActions.incidentId} = ${incidents.id} and ${incidentActions.actionType} = 'FALSE_ALARM' and ${incidentActions.userId} = ${incidents.outcomeBy} and ${incidentActions.actedAt} = ${incidents.outcomeAt})`,
      ),
    );
}

/** 조치한 사람이 이 사건에서 받은 체인 알림(`INCIDENT_STEP`)을 `ACTED`로 올립니다. 이미 `ACTED`이거나 발송 실패(`FAILED`)인 알림은 그대로 둡니다. */
export async function markStepNotificationsActed(db: DbReader, input: { incidentId: string; userId: string; at: Date }): Promise<number> {
  const rows = await db
    .update(notifications)
    .set({ status: "ACTED" })
    .where(
      and(
        eq(notifications.incidentId, input.incidentId),
        eq(notifications.userId, input.userId),
        inArray(notifications.type, ["INCIDENT_STEP", "LYING_CHECK"]),
        inArray(notifications.status, ["QUEUED", "SENT", "DELIVERED", "READ"]),
      ),
    )
    .returning({ id: notifications.id });
  if (rows.length > 0) {
    await db
      .insert(notificationEvents)
      .values(rows.map((row) => ({ notificationId: row.id, status: "ACTED" as const, occurredAt: input.at, source: "API" as const })))
      .onConflictDoNothing();
  }
  return rows.length;
}

/**
 * 누움 확인 사건을 낙상 체인으로 바꿉니다(F-INC-08 표 "낙상 체인으로 전환"). 단계와 상태는 그대로 두고, 방식을 `CHAIN`으로,
 * 다음 동작을 조치(`ACTION`)로, 마감을 `dueAt`으로 바꿉니다. 읽을 때 본 상태·누움 확인 방식일 때만 바꾸고, 바뀐 행이 없으면 false입니다.
 */
export async function switchLyingToChainByAction(db: DbReader, input: { incidentId: string; expectedStatus: IncidentStatus; dueAt: Date }): Promise<boolean> {
  const rows = await db
    .update(incidents)
    .set({ escalationMode: "CHAIN", timerPhase: "ACTION", timerDueAt: input.dueAt })
    .where(and(eq(incidents.id, input.incidentId), eq(incidents.status, input.expectedStatus), eq(incidents.escalationMode, "CONFIRM_ONLY")))
    .returning({ id: incidents.id });
  return rows.length === 1;
}

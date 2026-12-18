import { and, eq, inArray, isNull } from "drizzle-orm";
import { guardians, recipientAssignments } from "../db/schema/index.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { renderIncidentNotification } from "../incident/notification-templates.js";
import type { Logger } from "../logger.js";
import type { DbExecutor, OutboxContext } from "../queue/outbox.js";
import { applyFirstStepAbsence, type FirstStepOutcome } from "./absence.js";
import { scheduleReadTimer, type AlertTimerConfig } from "./timers.js";

// 1단계 시작 알림 (명세 03 F-ESC-01, F-DET-03 8번). 사건을 받을 때(#100)와 늦게 도착한 기록의 재확인 뒤(#105)가 같은 함수를 씁니다.
// 1차 담당자 단계 알림(`INCIDENT_STEP`, `step` 1), (켜져 있으면) 보호자 공유 알림, 1단계 확인 타이머를 부르는 쪽 트랜잭션에 함께 넣습니다.

/** 그 대상자의 1·2차 담당자(배정의 알림 순서 1·2). 배정이 없으면 null */
export async function findAlertAssignees(db: DbExecutor, recipientId: string): Promise<{ first: string | null; second: string | null }> {
  const rows = await db
    .select({ userId: recipientAssignments.userId, priority: recipientAssignments.alertPriority })
    .from(recipientAssignments)
    .where(and(eq(recipientAssignments.recipientId, recipientId), inArray(recipientAssignments.alertPriority, [1, 2])));
  return {
    first: rows.find((r) => r.priority === 1)?.userId ?? null,
    second: rows.find((r) => r.priority === 2)?.userId ?? null,
  };
}

/** 연결 중인 보호자 전원 */
export async function findLinkedGuardians(db: DbExecutor, recipientId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: guardians.userId })
    .from(guardians)
    .where(and(eq(guardians.recipientId, recipientId), isNull(guardians.unlinkedAt)));
  return rows.map((r) => r.userId);
}

export interface FirstStepInput {
  incidentId: string;
  traceId: string;
  recipientId: string;
  recipientName: string;
  isGuardianAlertEnabled: boolean;
  /** 감지한 카메라의 표시 이름 */
  cameraLabel: string;
  /** 1단계에 들어간 시각(DB 시각). 확인 타이머와 문구의 {시각}이 이 값을 씁니다. */
  at: Date;
}

/**
 * 1단계 시작: 1차 담당자 단계 알림, (켜져 있으면) 보호자 공유 알림, 1단계 확인 타이머(#103).
 * 사건의 `status`=`NOTIFYING_1ST`·`timer_phase`=`READ`·`timer_due_at`=`readTimerDueAt(at)`을 저장한 같은 트랜잭션에서 부릅니다. 타이머는 발송 성공이 아니라 단계에 들어간 시각부터 잽니다.
 * 1차 담당자가 부재이면 같은 트랜잭션에서 2차 단계로 바로 넘깁니다(F-RCP-06, #194). 결과의 `step`으로 실시간 알림의 단계를 맞추고,
 * `isAllAbsent`이면 커밋한 뒤 운영에 알립니다(`absenceOpsAlert`).
 */
export async function requestFirstStep(
  ctx: OutboxContext,
  deps: { alert: Pick<AlertTimerConfig, "read_timeout_sec">; logger: Logger },
  input: FirstStepInput,
): Promise<FirstStepOutcome> {
  await scheduleReadTimer(ctx, deps.alert, { incidentId: input.incidentId, traceId: input.traceId, step: 1, enteredAt: input.at });
  const assignees = await findAlertAssignees(ctx.tx, input.recipientId);
  const { first } = assignees;
  const text = { recipientName: input.recipientName, cameraLabel: input.cameraLabel, at: input.at };
  if (first) {
    await requestIncidentNotification(ctx, {
      incidentId: input.incidentId,
      userId: first,
      type: "INCIDENT_STEP",
      step: 1,
      target: "ASSIGNEE",
      ...renderIncidentNotification("STEP_FALL", text),
      traceId: input.traceId,
    });
  } else {
    // 1차 배정이 없으면 보낼 곳이 없습니다. 확인 타이머는 등록돼 있어 마감에 2차로 넘어갑니다(#103).
    deps.logger.warn("1차 담당자가 없어 1차 알림을 만들지 않음", { traceId: input.traceId, incidentId: input.incidentId });
  }
  if (input.isGuardianAlertEnabled) {
    await requestGuardianFallAlerts(ctx, { incidentId: input.incidentId, traceId: input.traceId, recipientId: input.recipientId, text });
  }
  return applyFirstStepAbsence(ctx, deps, { id: input.incidentId, recipientId: input.recipientId, traceId: input.traceId }, assignees, input.at);
}

/**
 * 연결 중인 보호자 전원에게 보호자 공유 알림(`INCIDENT_GUARDIAN`)을 만듭니다. 켜져 있는지(`isGuardianAlertEnabled`)는 부르는 쪽이 봅니다.
 * 1단계 시작과 누움 확인 사건이 낙상 체인으로 넘어갈 때(F-INC-08 5번) 같은 함수를 씁니다.
 */
export async function requestGuardianFallAlerts(
  ctx: OutboxContext,
  input: { incidentId: string; traceId: string; recipientId: string; text: { recipientName: string; cameraLabel: string; at: Date } },
): Promise<void> {
  for (const guardian of await findLinkedGuardians(ctx.tx, input.recipientId)) {
    await requestIncidentNotification(ctx, {
      incidentId: input.incidentId,
      userId: guardian,
      type: "INCIDENT_GUARDIAN",
      step: null,
      target: "GUARDIAN",
      ...renderIncidentNotification("GUARDIAN_FALL", input.text),
      traceId: input.traceId,
    });
  }
}

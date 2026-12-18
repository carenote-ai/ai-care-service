import { randomUUID } from "node:crypto";
import { idempotencyKey, type IncidentStatus, type SelfCheckReply, type Step } from "@ai-care/contracts";
import { and, count, eq, gt, gte, inArray, sql } from "drizzle-orm";
import { createAuditLog } from "../audit/log.js";
import type { DetectionConfig } from "../config/schema.js";
import { createAuditStore } from "../db/audit-store.js";
import { emergencyCalls, incidentEvents, incidents, notificationEvents, notifications, pushTokens, recipients } from "../db/schema/index.js";
import { insertWithDisplayNo } from "../incident/display-no.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import { requestIncidentNotification } from "../incident/incident-notification.js";
import { lockRecipientIncidents } from "../incident/locks.js";
import { renderIncidentNotification } from "../incident/notification-templates.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import { createEnvelope } from "../queue/envelope.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import type { DbExecutor, OutboxContext } from "../queue/outbox.js";
import { startCloseCheck, type CloseCheckConfig } from "./close-check.js";
import { findAlertAssignees, findLinkedGuardians } from "./first-step.js";
import type { EscalationPhaseRegistry, IncidentRow, PhaseHandlerInput, PhaseHandlerResult } from "./phase-registry.js";
import { dbNow, enqueueEscalationTimer, secondsAfter } from "./timers.js";

// 도움 요청(명세 03 F-DET-05)과 본인 확인(F-INC-12)의 서버 쪽 공통 함수 (이슈 #170).
//
// 도움 요청
// - `createHelpRequest`: 대상자 잠금 → 같은 요청 ID면 처음 결과 → 1시간 상한 → 진행 중 사건이 있으면 그 사건에 "도움 요청"을 기록하고 바로 119,
//   없으면 `HELP_REQUEST` 사건을 `DIRECT_119`·`ESCALATED_119`로 만들고 다음 동작 `HELP_GRACE`(취소 유예 `help.cancel_grace_sec`)를 둡니다.
//   받는 사람은 1차 담당자와 보호자이고 2차에게는 보내지 않습니다. 감지 점수 없이 "도움 요청"으로 기록합니다.
// - `cancelHelpRequest`: 유예 안에, 아직 119 접수 기록이 없을 때만 `DISMISSED`(종료 수단 `SELF_CONFIRM`)로 끝냅니다(01장 4-1의 `ESCALATED_119` → `DISMISSED`).
// - `HELP_GRACE` 처리기: 유예가 지나면 119 접수 공통 함수(#104, 사유 `HELP_REQUEST`)를 커밋한 뒤 부릅니다. 폰이 꺼져 있어도 타이머·주기 점검(#107)이 부릅니다.
//   재확인은 하지 않고, 하루 상한·시스템 전체 상한은 접수 기록으로 셉니다(119 보류·미룸은 하지 않음, `call-gate.ts`).
//
// 본인 확인
// - `requestSelfChecks`: 낙상 사건을 만든 트랜잭션에서 대상자 폰마다 `SELF_CHECK`를 긴급 채널로 보냅니다(`PUSH_SEND`의 `target` `GENERAL`, `step` 없음. 06장 4).
//   대상자 폰 목록은 부르는 쪽이 넘깁니다(`RecipientPhoneDirectory`, 서버는 `recipientPhonesFromDb`). 푸시 토큰이 없는 폰에는 알림 행만 남깁니다.
// - `replySelfCheck`: `OK`는 오탐(`SELF_CONFIRM`)으로 끝내고 닫은 뒤 확인(#135)을 시작, `HELP`는 재확인 없이 바로 119.
//   시스템의 회복 판정과 나란히 둡니다: 둘 다 조건부 업데이트라 먼저 온 쪽이 적용되고, 늦은 쪽은 바뀐 행이 0이라 아무것도 하지 않습니다.

/** 끝나지 않은 사건 상태 가운데 도움 요청을 합칠 수 있는 것. `ESCALATED_119`도 진행 중입니다. */
const OPEN_FOR_HELP: IncidentStatus[] = ["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"];
/** "도와주세요"·합친 도움 요청으로 바로 119로 넘길 수 있는 상태. `ESCALATED_119`는 이미 넘어가 있습니다. */
const ESCALATABLE: IncidentStatus[] = ["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING"];

export type HelpRequestConfig = Pick<DetectionConfig, "help"> & { alert: Pick<DetectionConfig["alert"], "call_retry_safety_sec"> };

/** 119 접수 공통 함수(#104)를 사유 `HELP_REQUEST`로 부릅니다. 커밋한 뒤에 부르고 던지지 않습니다(`createEmergencyCallAdapters`). */
export type ReportHelp119 = (incident: { id: string; traceId: string }, options?: { expectedPhase?: "HELP_GRACE" }) => Promise<void>;

export { noRecipientPhones, type RecipientPhoneDirectory } from "../recipients/recipient-phones.js";

const stepOf = (incident: Pick<IncidentRow, "currentStep">): Step | null => (incident.currentStep === 1 || incident.currentStep === 2 ? incident.currentStep : null);

async function recipientOf(db: DbExecutor, recipientId: string): Promise<{ name: string; isGuardianAlertEnabled: boolean }> {
  const [row] = await db.select({ name: recipients.name, isGuardianAlertEnabled: recipients.isGuardianAlertEnabled }).from(recipients).where(eq(recipients.id, recipientId)).limit(1);
  if (!row) {
    throw new Error("대상자를 찾을 수 없습니다");
  }
  return row;
}

/** 종료 후처리(`INCIDENT_CLOSED`, F-INC-07, #134)를 사건을 끝낸 트랜잭션에 넣습니다. 영상·열람·사건 모드는 긴급 워커가 정리합니다. 같은 사건은 키가 같아 한 번만 처리됩니다. */
async function enqueueClosed(ctx: OutboxContext, incident: { id: string; traceId: string }): Promise<void> {
  await ctx.enqueue({
    queue: "EMERGENCY",
    message: createEnvelope({
      type: "INCIDENT_CLOSED",
      idempotencyKey: idempotencyKey.incidentClosed(incident.id),
      traceId: incident.traceId,
      incidentId: incident.id,
      payload: { incidentId: incident.id },
    }),
  });
}

/**
 * 진행 중인 사건을 재확인 없이 바로 119로 넘깁니다("도와주세요", 진행 중 사건에 합친 도움 요청). 부르는 쪽이 사건 행을 잠근 트랜잭션에서 부릅니다.
 * - 체인 중·회복 확인 대기: 조건부 업데이트로 `ESCALATED_119`. 체인 단계 알림은 멈춥니다.
 *   다음 동작은 `HELP_GRACE`, 마감은 `alert.call_retry_safety_sec` 뒤로 둡니다. 커밋한 뒤 접수하기 전에 프로그램이 멈춰도 주기 점검이 `HELP_GRACE` 처리기로 접수합니다.
 *   정상이면 접수 공통 함수가 다음 동작을 `CALL_RETRY`로 바꿉니다.
 * - 이미 `ESCALATED_119`: 상태는 그대로, 취소 유예 중인 도움 요청이면 유예를 기다리지 않고 바로 접수합니다. 이미 접수 기록이 있으면 접수하지 않습니다.
 * 바꾼 행이 없으면(그 사이 끝났음) null을 돌려주고 119로 가지 않습니다. `reason`은 사건 이력의 `STEP_CHANGED`에 씁니다.
 * 접수는 `expectedPhase` `HELP_GRACE`로 부릅니다(그 사이 취소·조치로 다음 동작이 바뀌었으면 접수하지 않음).
 */
export async function escalateByHelp(
  ctx: OutboxContext,
  alert: Pick<DetectionConfig["alert"], "call_retry_safety_sec">,
  incident: IncidentRow,
  now: Date,
  reason: "HELP_REQUEST_MERGED" | "SELF_CHECK_HELP",
): Promise<{ status: IncidentStatus; shouldReport: boolean } | null> {
  if (ESCALATABLE.includes(incident.status)) {
    const changed = await ctx.tx
      .update(incidents)
      .set({
        status: "ESCALATED_119",
        escalatedAt: now,
        chainStoppedAt: incident.chainStoppedAt ?? now,
        timerPhase: "HELP_GRACE",
        timerDueAt: secondsAfter(now, alert.call_retry_safety_sec),
      })
      .where(and(eq(incidents.id, incident.id), inArray(incidents.status, ESCALATABLE)))
      .returning({ id: incidents.id });
    if (changed.length === 0) {
      return null;
    }
    await recordIncidentEvent(ctx.tx, {
      incidentId: incident.id,
      kind: "STEP_CHANGED",
      detail: { reason, fromStatus: incident.status, toStatus: "ESCALATED_119", fromPhase: incident.timerPhase },
      occurredAt: now,
    });
    return { status: "ESCALATED_119", shouldReport: true };
  }
  if (incident.status !== "ESCALATED_119") {
    return null;
  }
  const [call] = await ctx.tx.select({ id: emergencyCalls.id }).from(emergencyCalls).where(eq(emergencyCalls.incidentId, incident.id)).limit(1);
  if (call) {
    return { status: "ESCALATED_119", shouldReport: false };
  }
  return { status: "ESCALATED_119", shouldReport: incident.timerPhase === "HELP_GRACE" };
}

export interface CreateHelpRequestInput {
  recipientId: string;
  /** 요청한 대상자 폰. 사건 이력·보안 이벤트의 주체로만 씁니다. */
  recipientDeviceId: string;
  /** 폰이 요청마다 만드는 UUID. 사건의 `source_event_id`로 두어 같은 값이면 처음 결과를 돌려줍니다. */
  clientRequestId: string;
  traceId: string;
}

export type CreateHelpRequestResult =
  | { kind: "CREATED"; incidentId: string; status: IncidentStatus; cancelDeadlineAt: Date; recipientId: string; traceId: string; now: Date }
  | { kind: "MERGED"; incidentId: string; status: IncidentStatus; afterCommit: (() => Promise<void>) | null; recipientId: string; traceId: string; now: Date }
  | { kind: "REPLAY"; incidentId: string; status: IncidentStatus; cancelDeadlineAt: Date | null; isMerged: boolean }
  | { kind: "LIMITED"; afterCommit: () => Promise<void> };

export interface HelpRequestDeps {
  config: HelpRequestConfig;
  logger: Logger;
  sendOpsAlert: SendOpsAlert;
  reportHelp119: ReportHelp119;
}

/** 처음 정한 취소 마감(받은 시각 + 유예). `HELP_GRACE` 처리기가 `timer_due_at`을 접수 재시도용으로 미루므로 취소는 이 값으로도 봅니다. */
const cancelDeadlineOf = (incident: Pick<IncidentRow, "receivedAt">, help: DetectionConfig["help"]): Date => secondsAfter(incident.receivedAt, help.cancel_grace_sec);

/**
 * 지금 취소할 수 있는 남은 초(올림). 취소 API(`cancelHelpRequest`)가 받는 조건과 같습니다: 접수 기록이 없고, 다음 동작이 `HELP_GRACE`이며 그 마감과 처음 정한 취소 마감이 지나지 않음.
 * 받을 수 없으면 null입니다. `GET /recipient-devices/me`가 폰 화면의 취소 창(`RC-011`) 남은 시간으로 씁니다.
 */
export function helpCancelRemainingSec(
  incident: Pick<IncidentRow, "receivedAt" | "timerPhase" | "timerDueAt">,
  state: { hasCall: boolean; now: Date },
  help: DetectionConfig["help"],
): number | null {
  if (state.hasCall || incident.timerPhase !== "HELP_GRACE" || incident.timerDueAt === null || incident.timerDueAt.getTime() <= state.now.getTime()) {
    return null;
  }
  const remainingMs = cancelDeadlineOf(incident, help).getTime() - state.now.getTime();
  return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : null;
}

/** 1시간 안에 이 대상자가 새로 만든 도움 요청 사건 수(DB 시각 기준). */
async function countRecentHelpRequests(db: DbExecutor, recipientId: string, now: Date): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(incidents)
    .where(and(eq(incidents.recipientId, recipientId), eq(incidents.type, "HELP_REQUEST"), gte(incidents.receivedAt, new Date(now.getTime() - 60 * 60 * 1000))));
  return Number(row?.n ?? 0);
}

/** 같은 요청 ID로 앞서 만든 사건, 또는 앞서 합친 사건(사건 이력의 `clientRequestId`). */
async function findReplay(db: DbExecutor, help: DetectionConfig["help"], recipientId: string, clientRequestId: string): Promise<CreateHelpRequestResult | null> {
  const [created] = await db
    .select({ id: incidents.id, status: incidents.status, timerPhase: incidents.timerPhase, receivedAt: incidents.receivedAt })
    .from(incidents)
    .where(and(eq(incidents.recipientId, recipientId), eq(incidents.type, "HELP_REQUEST"), eq(incidents.sourceEventId, clientRequestId)))
    .limit(1);
  if (created) {
    return { kind: "REPLAY", incidentId: created.id, status: created.status, cancelDeadlineAt: created.timerPhase === "HELP_GRACE" ? cancelDeadlineOf(created, help) : null, isMerged: false };
  }
  const [merged] = await db
    .select({ id: incidents.id, status: incidents.status })
    .from(incidentEvents)
    .innerJoin(incidents, eq(incidents.id, incidentEvents.incidentId))
    .where(and(eq(incidents.recipientId, recipientId), eq(incidentEvents.kind, "HELP_REQUESTED"), sql`${incidentEvents.detail} ->> 'clientRequestId' = ${clientRequestId}`))
    .limit(1);
  return merged ? { kind: "REPLAY", incidentId: merged.id, status: merged.status, cancelDeadlineAt: null, isMerged: true } : null;
}

/** 1차 담당자에게 "도움 요청" 상황 알림, 보호자 공유 알림이 켜져 있으면 보호자에게도. 단계 알림이 아니라 `step`은 없습니다(DLQ에서 단계 전환 없음). */
async function notifyHelpRequest(ctx: OutboxContext, input: { incidentId: string; recipientId: string; traceId: string; at: Date }): Promise<void> {
  const recipient = await recipientOf(ctx.tx, input.recipientId);
  const text = { recipientName: recipient.name, at: input.at };
  const { first } = await findAlertAssignees(ctx.tx, input.recipientId);
  if (first) {
    await requestIncidentNotification(ctx, {
      incidentId: input.incidentId,
      userId: first,
      type: "INCIDENT_STEP",
      step: null,
      target: "ASSIGNEE",
      ...renderIncidentNotification("STEP_HELP_REQUEST", text),
      traceId: input.traceId,
    });
  }
  if (recipient.isGuardianAlertEnabled) {
    for (const guardian of await findLinkedGuardians(ctx.tx, input.recipientId)) {
      await requestIncidentNotification(ctx, {
        incidentId: input.incidentId,
        userId: guardian,
        type: "INCIDENT_GUARDIAN",
        step: null,
        target: "GUARDIAN",
        ...renderIncidentNotification("GUARDIAN_HELP_REQUEST", text),
        traceId: input.traceId,
      });
    }
  }
}

/**
 * 도움 요청 하나(F-DET-05 3번). 부르는 쪽(API)이 연 트랜잭션에서 부르고, 돌려받은 `afterCommit`은 커밋한 뒤 부릅니다.
 * 대상자 잠금(`lockRecipientIncidents`)을 먼저 잡아 같은 대상자의 낙상·누움·도움 요청 사건 생성과 겹치지 않게 합니다.
 */
export async function createHelpRequest(ctx: OutboxContext, deps: HelpRequestDeps, input: CreateHelpRequestInput): Promise<CreateHelpRequestResult> {
  const { tx } = ctx;
  const { config, logger } = deps;
  await lockRecipientIncidents(tx, input.recipientId);
  const replay = await findReplay(tx, config.help, input.recipientId, input.clientRequestId);
  if (replay) {
    return replay;
  }
  const now = await dbNow(tx);

  // 진행 중인 사건이 있으면 새 사건을 만들지 않습니다(상한도 새 사건에만 셉니다).
  const [open] = await tx
    .select()
    .from(incidents)
    .where(and(eq(incidents.recipientId, input.recipientId), inArray(incidents.status, OPEN_FOR_HELP)))
    .orderBy(sql`${incidents.receivedAt} DESC`)
    .limit(1)
    .for("update");
  if (open) {
    const escalated = await escalateByHelp(ctx, config.alert, open, now, "HELP_REQUEST_MERGED");
    await recordIncidentEvent(tx, {
      incidentId: open.id,
      kind: "HELP_REQUESTED",
      detail: { recipientDeviceId: input.recipientDeviceId, clientRequestId: input.clientRequestId, isMerged: true },
      occurredAt: now,
    });
    logger.info("진행 중인 사건에 도움 요청을 기록하고 119로 넘김", { traceId: open.traceId, incidentId: open.id, status: escalated?.status ?? open.status });
    const report = escalated?.shouldReport ? () => deps.reportHelp119({ id: open.id, traceId: open.traceId }, { expectedPhase: "HELP_GRACE" }) : null;
    return { kind: "MERGED", incidentId: open.id, status: escalated?.status ?? open.status, afterCommit: report, recipientId: open.recipientId, traceId: open.traceId, now };
  }

  const recent = await countRecentHelpRequests(tx, input.recipientId, now);
  if (recent >= config.help.request_max_per_hour) {
    // 새 사건 없이 보안 이벤트(감사 로그 한 줄, #100와 같은 모양)와 1차 담당자·운영 알림(F-DET-05, 보안 SR-35).
    await createAuditLog({ store: createAuditStore(tx) }).record({
      action: "HELP_REQUEST_LIMITED",
      actor: { type: "DEVICE", id: input.recipientDeviceId },
      targetId: input.recipientId,
      result: "FAILURE",
      detail: { securityEvent: true, limitPerHour: config.help.request_max_per_hour, recentCount: recent },
      eventId: randomUUID(),
      traceId: input.traceId,
    });
    const { first } = await findAlertAssignees(tx, input.recipientId);
    if (first) {
      await requestGeneralNotification(ctx, { userId: first, type: "HELP_REQUEST_LIMITED", reference: { kind: "recipient", id: input.recipientId }, traceId: input.traceId });
    }
    logger.warn("도움 요청 1시간 상한을 넘어 사건을 만들지 않음", { traceId: input.traceId, recipientId: input.recipientId, recentCount: recent });
    // 한 시간 칸마다 한 번만 운영에 알립니다(같은 칸에 다시 넘으면 중복 방지 키가 막음).
    const hourBucket = Math.floor(now.getTime() / (60 * 60 * 1000));
    return {
      kind: "LIMITED",
      afterCommit: async () => {
        await deps.sendOpsAlert({ kind: "HELP_REQUEST_LIMITED", subjectId: input.recipientId, reason: "HELP_REQUEST_LIMIT", discriminator: `H${hourBucket}`, traceId: input.traceId });
      },
    };
  }

  const cancelDeadlineAt = secondsAfter(now, config.help.cancel_grace_sec);
  const [incident] = await insertWithDisplayNo(tx, "HELP_REQUEST", now, (displayNo) =>
    tx
      .insert(incidents)
      .values({
        id: randomUUID(),
        displayNo,
        recipientId: input.recipientId,
        type: "HELP_REQUEST",
        status: "ESCALATED_119",
        escalationMode: "DIRECT_119",
        isTest: false,
        traceId: input.traceId,
        sourceEventId: input.clientRequestId,
        detectedAt: now,
        receivedAt: now,
        escalatedAt: now,
        currentStep: null,
        timerPhase: "HELP_GRACE",
        timerDueAt: cancelDeadlineAt,
      })
      .returning(),
  );
  if (!incident) {
    throw new Error("도움 요청 사건을 만들지 못했습니다");
  }
  await recordIncidentEvent(tx, {
    incidentId: incident.id,
    kind: "HELP_REQUESTED",
    detail: { recipientDeviceId: input.recipientDeviceId, clientRequestId: input.clientRequestId, isMerged: false, cancelDeadlineAt: cancelDeadlineAt.toISOString() },
    occurredAt: now,
  });
  await enqueueEscalationTimer(ctx, { incidentId: incident.id, traceId: incident.traceId, step: 1, phase: "HELP_GRACE", dueAt: cancelDeadlineAt, delaySec: config.help.cancel_grace_sec });
  await notifyHelpRequest(ctx, { incidentId: incident.id, recipientId: input.recipientId, traceId: incident.traceId, at: now });
  logger.info("도움 요청 사건을 만들고 취소 유예 뒤 119를 예약함", { traceId: incident.traceId, incidentId: incident.id });
  return { kind: "CREATED", incidentId: incident.id, status: incident.status, cancelDeadlineAt, recipientId: incident.recipientId, traceId: incident.traceId, now };
}

export type CancelHelpRequestResult =
  | { kind: "CANCELLED"; incident: IncidentRow; now: Date }
  | { kind: "ALREADY_CANCELLED"; incident: IncidentRow }
  | { kind: "NOT_FOUND" }
  | { kind: "NOT_CANCELLABLE"; status: IncidentStatus };

/**
 * 도움 요청 취소(F-DET-05 4번). 그 대상자의 도움 요청이고, 다음 동작이 `HELP_GRACE`이며, 처음 정한 취소 마감(DB 시각) 전이고, 119 접수 기록이 없을 때만 받습니다.
 * 유예가 지나 처리기가 `timer_due_at`을 미룬 뒤 접수 전에 멈췄어도 취소를 받지 않습니다(받으면 119가 빠짐).
 * 이미 취소했으면 처음 결과를 돌려줍니다. 마감 타이머·주기 점검과는 사건 행 잠금으로 순서가 정해집니다.
 */
export async function cancelHelpRequest(ctx: OutboxContext, deps: { config: Pick<DetectionConfig, "help">; logger: Logger }, input: { incidentId: string; recipientId: string }): Promise<CancelHelpRequestResult> {
  const { tx } = ctx;
  const [incident] = await tx.select().from(incidents).where(eq(incidents.id, input.incidentId)).limit(1).for("update");
  if (!incident || incident.recipientId !== input.recipientId || incident.type !== "HELP_REQUEST") {
    return { kind: "NOT_FOUND" };
  }
  if (incident.status === "DISMISSED" && incident.closeMethod === "SELF_CONFIRM") {
    return { kind: "ALREADY_CANCELLED", incident };
  }
  const now = await dbNow(tx);
  const [call] = await tx.select({ id: emergencyCalls.id }).from(emergencyCalls).where(eq(emergencyCalls.incidentId, incident.id)).limit(1);
  if (call || incident.timerPhase !== "HELP_GRACE" || incident.timerDueAt === null || incident.timerDueAt.getTime() <= now.getTime() || cancelDeadlineOf(incident, deps.config.help).getTime() <= now.getTime()) {
    return { kind: "NOT_CANCELLABLE", status: incident.status };
  }
  const [changed] = await tx
    .update(incidents)
    .set({ status: "DISMISSED", closeMethod: "SELF_CONFIRM", closedAt: now, closedBy: null, chainStoppedAt: now, timerPhase: null, timerDueAt: null })
    .where(and(eq(incidents.id, incident.id), eq(incidents.status, "ESCALATED_119"), eq(incidents.timerPhase, "HELP_GRACE"), gt(incidents.timerDueAt, now), gt(incidents.receivedAt, secondsAfter(now, -deps.config.help.cancel_grace_sec))))
    .returning();
  if (!changed) {
    return { kind: "NOT_CANCELLABLE", status: incident.status };
  }
  await recordIncidentEvent(tx, { incidentId: incident.id, kind: "HELP_REQUESTED", detail: { stage: "CANCELLED" }, occurredAt: now });
  await enqueueClosed(ctx, incident);
  deps.logger.info("도움 요청을 취소 유예 안에 취소함", { traceId: incident.traceId, incidentId: incident.id });
  return { kind: "CANCELLED", incident: changed, now };
}

/**
 * `HELP_GRACE` 처리기(#103 등록표). 유예가 지나도 취소가 없으면 119 접수 공통 함수를 커밋한 뒤 부릅니다(사유 `HELP_REQUEST`).
 * 접수가 멈춰도 `alert.call_retry_safety_sec` 뒤 다시 깨우도록 마감만 늦춥니다. 접수 공통 함수가 다음 동작을 `CALL_RETRY`로 바꿉니다.
 */
export function createHelpGraceHandlers(deps: { reportHelp119: ReportHelp119; alert: Pick<DetectionConfig["alert"], "call_retry_safety_sec">; logger: Logger }): EscalationPhaseRegistry {
  return {
    HELP_GRACE: async ({ ctx, incident, now }: PhaseHandlerInput): Promise<PhaseHandlerResult> => {
      if (incident.status !== "ESCALATED_119") {
        return { kind: "NO_CHANGE", reason: "NOT_IN_STEP" };
      }
      const changed = await ctx.tx
        .update(incidents)
        .set({ timerDueAt: secondsAfter(now, deps.alert.call_retry_safety_sec) })
        .where(and(eq(incidents.id, incident.id), eq(incidents.status, "ESCALATED_119"), eq(incidents.timerPhase, "HELP_GRACE")))
        .returning({ id: incidents.id });
      if (changed.length === 0) {
        return { kind: "NO_CHANGE", reason: "ALREADY_CHANGED" };
      }
      deps.logger.info("도움 요청 취소 유예가 지나 119 접수로 넘김", { traceId: incident.traceId, incidentId: incident.id });
      return {
        kind: "ADVANCED",
        change: { incidentId: incident.id, recipientId: incident.recipientId, status: incident.status, step: stepOf(incident), updatedAt: now, traceId: incident.traceId },
        afterCommit: () => deps.reportHelp119({ id: incident.id, traceId: incident.traceId }, { expectedPhase: "HELP_GRACE" }),
      };
    },
  };
}

/**
 * 본인 확인 알림(F-INC-12 1번). 낙상 사건을 만든 트랜잭션에서 대상자 폰마다 `SELF_CHECK`를 긴급 채널로 넣습니다.
 * 알림 행의 받는 사람은 대상자 폰(`recipient_device_id`)이고, `PUSH_SEND`는 긴급 큐·`target` `GENERAL`·`step` 없음입니다(06장 4, 부록 B 186번).
 * 대상자 폰이 없으면 아무것도 하지 않습니다(체인은 그대로). 장시간 누움·도움 요청 사건에는 부르지 않습니다.
 */
export async function requestSelfChecks(ctx: OutboxContext, input: { incidentId: string; traceId: string; phoneIds: readonly string[]; at: Date }): Promise<string[]> {
  const created: string[] = [];
  const text = renderIncidentNotification("SELF_CHECK", { recipientName: "", at: input.at });
  for (const phoneId of input.phoneIds) {
    const [row] = await ctx.tx
      .insert(notifications)
      .values({ userId: null, recipientDeviceId: phoneId, type: "SELF_CHECK", channel: "EMERGENCY", incidentId: input.incidentId, step: null, status: "QUEUED", title: text.title, body: text.body })
      .returning({ id: notifications.id });
    if (!row) {
      throw new Error("본인 확인 알림 행을 만들지 못했습니다");
    }
    await ctx.tx.insert(notificationEvents).values({ notificationId: row.id, status: "QUEUED", occurredAt: input.at, source: "API" });
    created.push(row.id);
    // 푸시 토큰을 올리지 않은 폰에는 발송을 넣지 않습니다(일반 알림 `requestGeneralNotification`과 같음, F-NTF-02).
    // 본인 확인은 체인 단계가 아니라 실패해도 119·단계 전환이 없고, 넣으면 재시도 뒤 DLQ의 운영 알림만 남습니다. 알림 행은 남겨 `GET /recipient-devices/me`가 보여 줍니다.
    const [token] = await ctx.tx.select({ id: pushTokens.id }).from(pushTokens).where(eq(pushTokens.recipientDeviceId, phoneId)).limit(1);
    if (!token) {
      continue;
    }
    await ctx.enqueue({
      queue: "EMERGENCY",
      message: createEnvelope({
        type: "PUSH_SEND",
        idempotencyKey: idempotencyKey.pushSend(row.id),
        traceId: input.traceId,
        incidentId: input.incidentId,
        payload: { notificationId: row.id, step: null, target: "GENERAL" },
      }),
    });
  }
  if (created.length > 0) {
    await recordIncidentEvent(ctx.tx, { incidentId: input.incidentId, kind: "SELF_CHECK", detail: { stage: "SENT", notificationIds: created }, occurredAt: input.at });
  }
  return created;
}

export type SelfCheckResult =
  | { kind: "ACCEPTED"; status: IncidentStatus; repliedAt: Date; afterCommit: (() => Promise<void>) | null; incident: IncidentRow }
  | { kind: "REPLAY"; status: IncidentStatus; repliedAt: Date }
  | { kind: "NOT_PENDING"; status: IncidentStatus };

/** 이 사건에 앞서 남긴 본인 확인의 답. */
async function previousSelfCheck(db: DbExecutor, incidentId: string): Promise<{ reply: string; at: Date } | null> {
  const rows = await db
    .select({ detail: incidentEvents.detail, occurredAt: incidentEvents.occurredAt })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId), eq(incidentEvents.kind, "SELF_CHECK")));
  for (const row of rows) {
    const detail = (row.detail ?? {}) as Record<string, unknown>;
    if (detail.stage === "REPLIED" && typeof detail.reply === "string") {
      return { reply: detail.reply, at: row.occurredAt };
    }
  }
  return null;
}

/**
 * 본인 확인의 답(F-INC-12 2·4번). 부르는 쪽이 대상자 폰의 대상자와 사건의 대상자가 같은지 먼저 봅니다.
 * 낙상 사건만 받습니다(누움·도움 요청 사건은 본인 확인을 보내지 않음). 같은 답을 다시 보내면 처음 결과를 돌려줍니다.
 * - `OK`: 조건부 업데이트로 `DISMISSED`(종료 수단 `SELF_CONFIRM`). 바뀐 행이 없으면(회복 판정·조치·119가 먼저 옴) 409. 닫은 뒤 확인(#135)을 시작합니다.
 * - `HELP`: `escalateByHelp`로 바로 119. 접수는 커밋한 뒤(`afterCommit`).
 */
export async function replySelfCheck(
  ctx: OutboxContext,
  deps: { alert: CloseCheckConfig & Pick<DetectionConfig["alert"], "call_retry_safety_sec">; logger: Logger; reportHelp119: ReportHelp119 },
  input: { incidentId: string; recipientId: string; recipientDeviceId: string; reply: SelfCheckReply },
): Promise<SelfCheckResult | { kind: "NOT_FOUND" }> {
  const { tx } = ctx;
  const [incident] = await tx.select().from(incidents).where(eq(incidents.id, input.incidentId)).limit(1).for("update");
  if (!incident || incident.recipientId !== input.recipientId) {
    return { kind: "NOT_FOUND" };
  }
  const previous = await previousSelfCheck(tx, incident.id);
  if (previous) {
    return previous.reply === input.reply ? { kind: "REPLAY", status: incident.status, repliedAt: previous.at } : { kind: "NOT_PENDING", status: incident.status };
  }
  if (incident.type !== "FALL") {
    return { kind: "NOT_PENDING", status: incident.status };
  }
  const now = await dbNow(tx);
  const replied = async () =>
    recordIncidentEvent(tx, { incidentId: incident.id, kind: "SELF_CHECK", detail: { stage: "REPLIED", reply: input.reply, recipientDeviceId: input.recipientDeviceId }, occurredAt: now });

  if (input.reply === "OK") {
    const [changed] = await tx
      .update(incidents)
      .set({ status: "DISMISSED", closeMethod: "SELF_CONFIRM", closedAt: now, closedBy: null, chainStoppedAt: incident.chainStoppedAt ?? now, timerPhase: null, timerDueAt: null })
      .where(and(eq(incidents.id, incident.id), inArray(incidents.status, ESCALATABLE)))
      .returning();
    if (!changed) {
      return { kind: "NOT_PENDING", status: incident.status };
    }
    await replied();
    await enqueueClosed(ctx, incident);
    await startCloseCheck(ctx, deps.alert, { id: incident.id, traceId: incident.traceId, currentStep: incident.currentStep }, now);
    deps.logger.info("본인 확인 '괜찮아요'로 사건을 오탐으로 끝내고 닫은 뒤 확인을 시작함", { traceId: incident.traceId, incidentId: incident.id });
    return { kind: "ACCEPTED", status: "DISMISSED", repliedAt: now, afterCommit: null, incident: changed };
  }

  const escalated = await escalateByHelp(ctx, deps.alert, incident, now, "SELF_CHECK_HELP");
  if (!escalated) {
    return { kind: "NOT_PENDING", status: incident.status };
  }
  await replied();
  deps.logger.info("본인 확인 '도와주세요'로 사건을 바로 119로 넘김", { traceId: incident.traceId, incidentId: incident.id });
  return {
    kind: "ACCEPTED",
    status: escalated.status,
    repliedAt: now,
    afterCommit: escalated.shouldReport ? () => deps.reportHelp119({ id: incident.id, traceId: incident.traceId }, { expectedPhase: "HELP_GRACE" }) : null,
    incident: { ...incident, status: escalated.status },
  };
}

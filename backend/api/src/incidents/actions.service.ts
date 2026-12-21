import { idempotencyKey, type ActionRequest, type ActionResponse, type IncidentStatus, type Role, type Step } from "@ai-care/contracts";
import {
  appErrorOf,
  createAuditLog,
  emergencyAuditPolicyFromConfig,
  notFound,
  validationFailed,
  withEmergencyAudit,
  type AuditFallbackInfo,
  type AuditLog,
  type DetectionConfig,
  type Logger,
} from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import type { EmergencyCall } from "@ai-care/shared/emergency-call";
import { enqueueEscalationTimer, enqueueIncidentReportOnce, notifyGuardiansOfLyingChain, secondsAfter } from "@ai-care/shared/escalation";
import { recordIncidentEvent } from "@ai-care/shared/incident";
import { createEnvelope, type Outbox, type OutboxContext } from "@ai-care/shared/queue";
import type { NotifyIncidentUpdated } from "@ai-care/shared/realtime";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as actionRepo from "./actions.repository.js";
import type { CheckFalseAutoCalls } from "./false-auto-calls.js";
import { decideAction, type ActionDecision } from "./actions.policy.js";
import { computeAccess, type AccessConfig, type ActionFact } from "./incident-access.js";
import * as repo from "./incidents.repository.js";

// 조치 기록 `POST /incidents/{incidentId}/actions` (명세 03 F-INC-03, 06장 3-2, 이슈 #108). 역할은 라우터가, 1·2차 배정 확인은 이 서비스가 합니다.
//
// 한 트랜잭션에 사건 잠금(`FOR UPDATE`) → 같은 요청 ID 확인(멱등) → 판단 → 조치 행 저장 → 사건 상태 조건부 업데이트(체인 정지) → 조치한 사람의 알림 `ACTED` 기록 → 종료 후처리 메시지(`INCIDENT_CLOSED`, #134)를 합니다.
// 타이머 처리·주기 점검도 같은 사건 행을 잠그고 읽으므로 조치와 동시에 와도 한쪽만 이깁니다. 조치가 먼저면 다음 동작이 비어 지난 타이머는 버려지고(`STALE`/`NO_PHASE`),
// 타이머가 먼저 2차로 넘겼으면 그 상태에서 조치가 저장됩니다(2차 단계에서도 1차는 조치할 수 있음).
// 커밋 뒤에 `INCIDENT_UPDATED`, 감사 로그(비상 기록 대상), 모의 119 접수(`CALL_119`)를 합니다. 감사 로그가 실패해도 조치와 체인 정지는 그대로입니다(#81).
// 감사 로그 `detail`·로그에는 이름·주소·전화번호·메모를 넣지 않습니다.

export interface ActionsDeps {
  db: NodePgDatabase<typeof schema>;
  outbox: Outbox;
  config: DetectionConfig;
  logger: Logger;
  /** 119 접수 공통 함수(#104). 켜져 있지 않으면(암호화 키·`ADMIN_WEB_BASE_URL` 없음) `CALL_119`는 조치만 저장하고 접수하지 못한 사실을 오류 로그에 남깁니다. */
  emergencyCall?: EmergencyCall | null;
  /** 조치의 감사 로그(비상 기록 대상). 생략하면 DB에 저장하는 기본 구현입니다. 시험에서 저장 실패를 흉내 낼 때 넘깁니다. */
  auditLog?: AuditLog;
  /** 비상 기록이 남을 때 부릅니다(운영 알림, `createFallbackOpsAlert`) */
  onAuditFallback?: (info: AuditFallbackInfo) => void | Promise<void>;
  /** 커밋된 뒤 열린 화면에 `INCIDENT_UPDATED`를 보냅니다(#101). 생략하면 보내지 않습니다. */
  incidentUpdated?: NotifyIncidentUpdated;
  /**
   * 조치가 사건을 끝낸 같은 트랜잭션 안에서 부릅니다: 출동 확인(F-INC-11, #135)·닫은 뒤 확인(F-INC-10)이 자리를 잡는 곳입니다.
   * 종료 후처리 메시지(`INCIDENT_CLOSED`, #134)는 이 자리와 상관없이 서비스가 넣습니다. 같은 요청 ID로 다시 온 요청(멱등 재시도)에서는 부르지 않습니다.
   * 함수를 돌려주면 커밋한 뒤에 부릅니다(던져도 조치는 그대로, 오류 로그만). 생략하면 아무것도 하지 않습니다. 라우터는 닫은 뒤 확인·출동 확인(#135, `createIncidentChecksAfterClose`)을 넘깁니다.
   */
  afterClose?: (ctx: OutboxContext, event: ActionClosedEvent) => Promise<(() => Promise<void>) | undefined | void>;
  /**
   * 오탐 조치(`FALSE_ALARM`)가 커밋된 뒤 부릅니다: 잘못된 자동 신고 집계와 운영 알림(F-INC-04 6번, #677, `createFalseAutoCallCheck`).
   * 같은 요청 ID로 다시 온 요청(멱등 재시도)에서는 부르지 않습니다. 던지지 않는 함수를 넘깁니다. 생략하면 부르지 않습니다.
   */
  checkFalseAutoCalls?: CheckFalseAutoCalls;
}

/** `afterClose`가 받는 값. 개인정보 없이 ID·코드만 있습니다. */
export interface ActionClosedEvent {
  incidentId: string;
  recipientId: string;
  actionId: string;
  actionType: ActionRequest["actionType"];
  closeMethod: string;
  actedBy: string;
  actedAt: Date;
  fromStatus: IncidentStatus;
  toStatus: "RESOLVED" | "DISMISSED";
  /** 닫기 전 사건의 단계(타이머 메시지의 `step`에 씀). 단계가 없으면 null */
  currentStep: number | null;
  traceId: string;
}

export interface ActionActor {
  userId: string;
  role: Role;
}

const stepOf = (value: number | null): Step | null => (value === 1 || value === 2 ? value : null);

const accessConfigOf = (config: DetectionConfig): AccessConfig => ({
  contactViewAfterCloseMin: config.incident.contact_view_after_close_min,
  contactViewExtendMin: config.incident.contact_view_extend_min,
  contactViewExtendMaxCount: config.incident.contact_view_extend_max_count,
  reopenWindowMin: config.incident.reopen_window_min,
});

const factOf = (action: repo.ActionRow): ActionFact => ({ userId: action.userId, actionType: action.actionType, actedAt: action.actedAt });

/** 사건을 끝낸 현장 대응·119 신고 조치 가운데 가장 이른 것과 가장 나중 조치(`#130`의 열람 판단과 같은 정의) */
function factsOf(actions: readonly repo.ActionRow[]): { closeAction: ActionFact | null; latestAction: ActionFact | null } {
  const closing = actions.find((action) => action.actionType === "ON_SITE" || action.actionType === "CALL_119");
  const latest = actions[actions.length - 1];
  return { closeAction: closing ? factOf(closing) : null, latestAction: latest ? factOf(latest) : null };
}

/** 결정이 `ACCEPT`이 아닐 때 부르는 쪽에 돌려줄 오류. */
function errorOf(decision: Exclude<ActionDecision, { kind: "ACCEPT" | "ESCALATE_CHAIN" }>, status: IncidentStatus): Error {
  switch (decision.kind) {
    case "ALREADY_CLOSED":
      return appErrorOf("INCIDENT_ALREADY_CLOSED", { status });
    case "NOT_ALLOWED":
      return appErrorOf("INCIDENT_ACTION_NOT_ALLOWED", { status });
    case "INVALID_CLOSE_METHOD":
      return validationFailed([{ field: "closeMethod", reason: decision.reason }]);
  }
}

export function createActionsService(deps: ActionsDeps) {
  const { db, outbox, config, logger } = deps;
  const accessConfig = accessConfigOf(config);
  const auditPolicy = emergencyAuditPolicyFromConfig(config);

  /** 감사 로그. 저장이 실패하거나 제한 시간(`audit.fallback_save_timeout_sec`)을 넘기면 비상 기록(`AUDIT_FALLBACK`)을 남기고 조치는 그대로입니다. */
  async function auditAction(input: {
    actorId: string;
    incidentId: string;
    traceId: string;
    detail: { actionType: string; closeMethod: string; fromStatus: string; toStatus: string; isOverride: boolean; hasMemo: boolean };
  }): Promise<void> {
    try {
      await withEmergencyAudit({
        audit: deps.auditLog ?? createAuditLog({ store: createAuditStore(db) }),
        logger,
        entry: { action: "INCIDENT_ACTION_RECORDED", actor: { type: "USER", id: input.actorId }, targetId: input.incidentId, traceId: input.traceId, detail: input.detail },
        timeoutMs: auditPolicy.timeoutMs,
        // 권한 검사는 트랜잭션 안에서 이미 끝났습니다.
        authorize: () => undefined,
        run: () => undefined,
        ...(deps.onAuditFallback ? { onFallback: deps.onAuditFallback } : {}),
      });
    } catch (error) {
      // 입력 오류처럼 비상 기록도 남기지 못한 경우. 조치는 이미 저장됐으므로 던지지 않고 오류 로그만 남깁니다.
      logger.error("조치의 감사 로그를 남기지 못함", { traceId: input.traceId, incidentId: input.incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  }

  /**
   * 모의 119 접수(사유 `MANUAL`). 처음 요청과 같은 요청 ID 재전송(`REPLAY`)이 모두 이 함수를 씁니다.
   * 접수 기록이 이미 있으면(`ALREADY_REPORTED`) 접수 기록을 만들지 않고 `retryAcceptance()`로 호출만 이어 갑니다(#292):
   * 앞의 요청이 웹훅 3번 실패로 끝났거나, 접수 기록만 커밋하고 호출 전에 멈춘 경우입니다. `retryAcceptance()`는 이미 접수됐거나(`ALREADY_ACCEPTED`)
   * 호출 중이면(`IN_FLIGHT`) 아무것도 하지 않아 중복 호출이 생기지 않습니다. 호출은 트랜잭션 밖에서 합니다(사건 잠금을 쥔 채 부르지 않음).
   * 119 신고 조치는 늘 사건을 `RESOLVED`로 닫은 뒤 부르므로 닫힌 사건 접수를 허용합니다(`isClosedAllowed`, #291).
   */
  async function reportEmergency(incidentId: string, traceId: string): Promise<void> {
    if (!deps.emergencyCall) {
      logger.error("119 신고 조치를 저장했지만 119 접수 함수가 켜져 있지 않아 접수하지 못함", { traceId, incidentId });
      return;
    }
    const reported = await deps.emergencyCall.report(outbox, { incidentId, trigger: "MANUAL", isClosedAllowed: true });
    logger.info("119 신고 조치의 접수 결과", { traceId, incidentId, result: reported.kind, ...(reported.kind === "NO_CHANGE" ? { reason: reported.reason } : {}) });
    if (reported.kind === "NO_CHANGE" && reported.reason === "ALREADY_REPORTED") {
      const retried = await deps.emergencyCall.retryAcceptance(outbox, { incidentId });
      logger.info("119 신고 조치의 접수를 이어 감", { traceId, incidentId, result: retried.kind, ...(retried.kind === "NO_CHANGE" ? { reason: retried.reason } : {}) });
    }
  }

  async function publishUpdated(input: { incidentId: string; recipientId: string; status: IncidentStatus; step: Step | null; at: Date; traceId: string }): Promise<void> {
    // 커밋된 뒤에만 보냅니다. 보내지 못해도 조치는 이미 저장됐으므로 던지지 않습니다(notifier가 던지지 않음).
    await deps.incidentUpdated?.({ incidentId: input.incidentId, recipientId: input.recipientId, status: input.status, step: input.step, isNew: false, updatedAt: input.at, traceId: input.traceId });
  }

  type Committed =
    | {
        kind: "SAVED";
        response: ActionResponse;
        recipientId: string;
        step: Step | null;
        at: Date;
        fromStatus: IncidentStatus;
        decision: Extract<ActionDecision, { kind: "ACCEPT" }>;
        closeMethod: string;
        hasMemo: boolean;
        afterCloseCommit: (() => Promise<void>) | null;
      }
    | { kind: "ESCALATED"; response: ActionResponse; recipientId: string; step: Step | null; at: Date; fromStatus: IncidentStatus }
    | { kind: "REPLAY"; response: ActionResponse; actionType: string; incidentId: string };

  return {
    /**
     * 조치를 저장합니다. 반환은 응답 `data`입니다.
     * - 404: 사건 없음, 또는 이 대상자에 배정되지 않음. 403 `INCIDENT_ACTION_NOT_ALLOWED`: 배정됐지만 1·2차가 아님(관리자·보호자는 라우터가 `AUTH_ROLE_FORBIDDEN`으로 거절).
     * - 같은 요청 ID(같은 사람·같은 사건): 처음 저장한 조치를 그대로 돌려줍니다. 다른 사람·다른 사건이 쓴 요청 ID는 400.
     * - 409 `INCIDENT_ALREADY_CLOSED`(`details.status`), 400 `VALIDATION_FAILED`(`RECOVERY_PENDING`의 어긋난 종료 수단 조합), 403(`ESCALATED_119`의 119 신고).
     */
    async record(actor: ActionActor, incidentId: string, body: ActionRequest, traceId: string): Promise<ActionResponse> {
      const committed = await outbox.transaction<Committed>(async (ctx) => {
        const { tx } = ctx;
        const row = await repo.lockIncident(tx, incidentId);
        if (!row) {
          throw notFound();
        }
        const { incident } = row;
        // 배정 확인: 이 대상자의 1·2차만 조치합니다. 배정이 없는 담당자는 없는 사건과 같은 404(부록 B 27번), 알림 순서가 없는 배정(조회만)은 403입니다.
        const assignment = await repo.findViewerAssignment(tx, incident.recipientId, actor.userId);
        if (!assignment) {
          throw notFound();
        }
        if (assignment.alertPriority !== 1 && assignment.alertPriority !== 2) {
          throw appErrorOf("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status });
        }

        // 같은 요청 ID로 이미 저장했으면 처음 결과를 돌려줍니다(멱등). 사건 행을 잠근 뒤라 같은 요청이 겹쳐도 한 건만 저장됩니다.
        const existing = await actionRepo.findActionByRequestId(tx, body.clientRequestId);
        if (existing) {
          if (existing.incidentId !== incident.id || existing.userId !== actor.userId) {
            throw validationFailed([{ field: "clientRequestId", reason: "already_used" }]);
          }
          return {
            kind: "REPLAY",
            actionType: existing.actionType,
            incidentId: incident.id,
            response: {
              incidentId: incident.id,
              status: incident.status,
              action: { id: existing.id, actionType: existing.actionType, actedBy: existing.userId, actedAt: existing.actedAt.toISOString() },
            },
          };
        }

        const now = await actionRepo.dbClock(tx);
        const actions = await repo.listActions(tx, [incident.id]);
        const facts = factsOf(actions);
        // 오탐 취소(F-INC-09)로 새 사건을 만든 사건은 오탐 뒤 119 신고를 받지 않습니다(새 사건이 체인을 이어 감, #179).
        const reopened = incident.status === "DISMISSED" ? await repo.findReopenedIncidentIds(tx, [incident.id]) : new Map<string, string>();
        const access = computeAccess(
          {
            now,
            status: incident.status,
            viewerId: actor.userId,
            alertPriority: assignment.alertPriority,
            ...facts,
            contactViewUntil: incident.contactViewUntil,
            extendCount: incident.contactViewExtendCount,
            extendedBy: incident.contactViewExtendedBy,
            isReopened: reopened.has(incident.id),
          },
          accessConfig,
        );
        const decision = decideAction({
          status: incident.status,
          escalationMode: incident.escalationMode,
          actionType: body.actionType,
          closeMethod: body.closeMethod,
          access,
          latestAction: facts.latestAction,
        });
        if (decision.kind === "ESCALATE_CHAIN") {
          // 누움 확인 → 낙상 체인(F-INC-08). 사건은 끝나지 않고 단계·상태도 그대로입니다. 방식과 다음 동작·마감만 바꿉니다.
          const dueAt = secondsAfter(now, config.alert.action_timeout_sec);
          const switched = await actionRepo.switchLyingToChainByAction(tx, { incidentId: incident.id, expectedStatus: incident.status, dueAt });
          if (!switched) {
            // 잠금을 잡고 읽은 직후라 보통 일어나지 않습니다. 일어나면 조치 행을 만들기 전에 던져 아무것도 남기지 않습니다.
            throw appErrorOf("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status });
          }
          const action = await actionRepo.insertAction(tx, {
            incidentId: incident.id,
            userId: actor.userId,
            actionType: "ESCALATE_CHAIN",
            closeMethod: null,
            memo: body.memo === undefined || body.memo === "" ? null : body.memo,
            clientRequestId: body.clientRequestId,
            actedAt: now,
          });
          const step = stepOf(incident.currentStep);
          if (step !== null) {
            // 조치 제한시간(`alert.action_timeout_sec`)을 새로 시작합니다. 같은 단계의 조치 타이머가 앞서 등록됐을 수 있어 `seq` 1로 키를 구분합니다(방식은 한 번만 바뀜).
            await enqueueEscalationTimer(ctx, { incidentId: incident.id, traceId: incident.traceId, step, phase: "ACTION", dueAt, delaySec: config.alert.action_timeout_sec, seq: 1 });
          }
          await recordIncidentEvent(tx, {
            incidentId: incident.id,
            kind: "STEP_CHANGED",
            detail: { reason: "ESCALATE_CHAIN", fromMode: "CONFIRM_ONLY", toMode: "CHAIN", step },
            occurredAt: now,
          });
          await notifyGuardiansOfLyingChain(ctx, incident, now);
          return {
            kind: "ESCALATED",
            recipientId: incident.recipientId,
            step,
            at: now,
            fromStatus: incident.status,
            response: {
              incidentId: incident.id,
              status: incident.status,
              action: { id: action.id, actionType: action.actionType, actedBy: action.userId, actedAt: action.actedAt.toISOString() },
            },
          };
        }
        if (decision.kind !== "ACCEPT") {
          throw errorOf(decision, incident.status);
        }

        // 조치 행과 사건 상태를 함께 저장합니다. 상태는 읽을 때 본 상태일 때만 바꿉니다(조건부 업데이트).
        const memo = body.memo === undefined || body.memo === "" ? null : body.memo;
        const action = await actionRepo.insertAction(tx, {
          incidentId: incident.id,
          userId: actor.userId,
          actionType: body.actionType,
          closeMethod: decision.closeMethod,
          memo,
          clientRequestId: body.clientRequestId,
          actedAt: now,
        });
        const isOpen = incident.status !== "RESOLVED" && incident.status !== "DISMISSED";
        const changed = await actionRepo.changeIncident(tx, {
          incidentId: incident.id,
          expectedStatus: incident.status,
          nextStatus: decision.nextStatus,
          closeMethod: decision.closeMethod,
          recordsClose: decision.recordsClose ? { at: now, by: actor.userId } : null,
          stopsChainAt: isOpen ? now : null,
          fillsFalseAlarmOutcome: decision.fillsFalseAlarmOutcome ? { at: now, by: actor.userId } : null,
        });
        if (!changed) {
          // 잠금을 잡고 읽은 직후라 보통 일어나지 않습니다. 일어나면 조치 행도 되돌리고 지금 상태를 알려 줍니다.
          throw appErrorOf("INCIDENT_ALREADY_CLOSED", { status: incident.status });
        }
        if (decision.clearsFalseAlarmOutcome) {
          await actionRepo.clearAutoFalseAlarmOutcome(tx, incident.id);
        }
        // 조치한 사람의 알림을 `ACTED`로 기록합니다(명세 F-INC-03 7번).
        await actionRepo.markStepNotificationsActed(tx, { incidentId: incident.id, userId: actor.userId, at: now });
        let afterCloseCommit: (() => Promise<void>) | null = null;
        if (decision.recordsClose) {
          // 종료 후처리(F-INC-07, #134)는 긴급 워커가 합니다. 같은 사건의 메시지는 키가 같아 한 번만 처리됩니다.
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
          if (incident.status === "DISMISSED") {
            // 오탐으로 끝낸 지 10분 안의 119 신고로 `RESOLVED`가 됨: 앞의 종료 후처리는 `DISMISSED`라 보고서를 넣지 않았을 수 있어 여기서 넣습니다(한 번만).
            await enqueueIncidentReportOnce(ctx, {
              incidentId: incident.id,
              traceId: incident.traceId,
              type: incident.type,
              status: decision.nextStatus,
              closeMethod: decision.closeMethod,
              recheckStartedAt: incident.recheckStartedAt,
              escalatedAt: incident.escalatedAt,
            });
          }
          afterCloseCommit = (await deps.afterClose?.(ctx, {
            incidentId: incident.id,
            recipientId: incident.recipientId,
            actionId: action.id,
            actionType: body.actionType,
            closeMethod: decision.closeMethod,
            actedBy: actor.userId,
            actedAt: now,
            fromStatus: incident.status,
            toStatus: decision.nextStatus,
            currentStep: incident.currentStep,
            traceId: incident.traceId,
          })) || null;
        }
        return {
          kind: "SAVED",
          recipientId: incident.recipientId,
          step: stepOf(incident.currentStep),
          at: now,
          fromStatus: incident.status,
          decision,
          closeMethod: decision.closeMethod,
          hasMemo: memo !== null,
          afterCloseCommit,
          response: {
            incidentId: incident.id,
            status: decision.nextStatus,
            action: { id: action.id, actionType: action.actionType, actedBy: action.userId, actedAt: action.actedAt.toISOString() },
          },
        };
      });

      if (committed.kind === "REPLAY") {
        // 앞의 요청이 저장은 했지만 119 접수에서 끊겼을 수 있습니다(응답을 못 받은 앱의 재시도). 접수 기록이 없으면 만들고, 있으면 접수되지 않은 호출을 이어 갑니다(#292).
        if (committed.actionType === "CALL_119") {
          await reportEmergency(committed.incidentId, traceId);
        }
        logger.info("같은 요청 ID의 조치를 다시 받아 처음 결과를 돌려줌", { traceId, incidentId: committed.incidentId });
        return committed.response;
      }

      if (committed.kind === "ESCALATED") {
        logger.info("누움 확인 사건을 낙상 체인으로 전환", { traceId, incidentId: committed.response.incidentId, fromStatus: committed.fromStatus });
        await publishUpdated({ incidentId: committed.response.incidentId, recipientId: committed.recipientId, status: committed.response.status, step: committed.step, at: committed.at, traceId });
        await auditAction({
          actorId: actor.userId,
          incidentId: committed.response.incidentId,
          traceId,
          detail: { actionType: body.actionType, closeMethod: "NONE", fromStatus: committed.fromStatus, toStatus: committed.response.status, isOverride: false, hasMemo: body.memo !== undefined && body.memo !== "" },
        });
        return committed.response;
      }

      logger.info("조치를 저장", {
        traceId,
        incidentId: committed.response.incidentId,
        actionType: body.actionType,
        fromStatus: committed.fromStatus,
        toStatus: committed.response.status,
        isOverride: committed.decision.isOverride,
      });
      await publishUpdated({ incidentId: committed.response.incidentId, recipientId: committed.recipientId, status: committed.response.status, step: committed.step, at: committed.at, traceId });
      if (committed.afterCloseCommit) {
        try {
          await committed.afterCloseCommit();
        } catch (error) {
          logger.error("조치로 사건을 끝낸 뒤처리 실패", { traceId, incidentId: committed.response.incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
        }
      }
      if (body.actionType === "FALSE_ALARM") {
        await deps.checkFalseAutoCalls?.(committed.recipientId, traceId);
      }
      // 감사 로그는 119 접수와 나란히 합니다: 접수(최대 22초)가 감사 로그 저장(최대 `audit.fallback_save_timeout_sec`)을 기다리지 않고, 접수가 던져도 감사 로그는 남습니다.
      const auditing = auditAction({
        actorId: actor.userId,
        incidentId: committed.response.incidentId,
        traceId,
        detail: {
          actionType: body.actionType,
          closeMethod: committed.closeMethod,
          fromStatus: committed.fromStatus,
          toStatus: committed.response.status,
          isOverride: committed.decision.isOverride,
          hasMemo: committed.hasMemo,
        },
      });
      try {
        if (committed.decision.reportsEmergency) {
          await reportEmergency(committed.response.incidentId, traceId);
        }
      } finally {
        await auditing;
      }
      return committed.response;
    },
  };
}

export type ActionsService = ReturnType<typeof createActionsService>;

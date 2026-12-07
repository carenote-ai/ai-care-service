import type { QueueMessage } from "@ai-care/contracts";
import { eq } from "drizzle-orm";
import { incidents } from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import type { MessageHandler } from "../queue/consumer.js";
import { createOutboxContext, type Outbox, type OutboxDatabase } from "../queue/outbox.js";
import type { NotifyIncidentUpdated } from "../realtime/incident-updated.js";
import { alertUnhandledPhase, isTimerCurrent, runEscalationPhase, type EscalationPhaseRegistry, type IncidentChange, type TimerRef } from "./phase-registry.js";

// 긴급 워커의 `ESCALATION_TIMER` 처리 (명세 F-ESC-02 1~3번, F-NTF-01 9·10번, 이슈 #103 할 일 3·4·7).
// 처리 순서는 `processQueueMessage`를 따릅니다: 처리 전 확인(지난 타이머는 키를 남기지 않고 지움) → 중복 방지 키 확인
//   → 한 트랜잭션에 [키, 사건 잠금, 처리기(조건부 업데이트, 다음 알림·타이머 아웃박스, 사건 이력)] → 커밋 직후 아웃박스 발행 → 메시지 삭제.
// 같은 메시지가 두 번 와도 키와 조건부 업데이트가 막아 2차 알림은 한 번만 갑니다. 워커가 중간에 죽으면 키가 없어 메시지가 다시 보이고 처음부터 처리합니다.

export class UnhandledEscalationPhaseError extends Error {
  constructor() {
    super("처리기가 등록되지 않은 다음 동작");
    this.name = "UnhandledEscalationPhaseError";
  }
}

export class MalformedTimerMessageError extends Error {
  constructor() {
    super("사건 ID가 없는 타이머 메시지");
    this.name = "MalformedTimerMessageError";
  }
}

function timerOf(message: QueueMessage): { incidentId: string; timer: TimerRef } | null {
  if (message.type !== "ESCALATION_TIMER" || message.incidentId === null) {
    return null;
  }
  const { step, phase, dueAt } = message.payload;
  return { incidentId: message.incidentId, timer: { step, phase, dueAt: new Date(dueAt) } };
}

/**
 * 처리 전 확인(`processQueueMessage`의 `shouldProcess`). 지난 타이머(그 사이 조치 타이머가 등록됐거나 다음 단계로 넘어감)와 사건이 없는 타이머는
 * 중복 방지 키를 남기지 않고 지웁니다. 키를 남기지 않는 것은 같은 단계·종류를 나중에 다시 등록할 때(#107 복구 뒤 이어 가기) 막히지 않게 하려는 것입니다.
 * 이미 조치된 사건인지는 잠금을 잡은 뒤 처리기가 봅니다(여기서는 잠그지 않으므로 판단하지 않음). 다른 종류의 메시지는 통과시킵니다.
 */
export function createEscalationTimerGuard(db: Pick<OutboxDatabase, "select">): (message: QueueMessage) => Promise<boolean> {
  return async (message) => {
    const ref = timerOf(message);
    if (!ref) {
      return true;
    }
    const [incident] = await db
      .select({ timerPhase: incidents.timerPhase, currentStep: incidents.currentStep, timerDueAt: incidents.timerDueAt })
      .from(incidents)
      .where(eq(incidents.id, ref.incidentId))
      .limit(1);
    return incident !== undefined && isTimerCurrent(incident, ref.timer);
  };
}

export interface EscalationTimerHandlerDeps {
  db: OutboxDatabase;
  /** 커밋 직후 다음 알림·타이머를 바로 SQS로 보냅니다. 못 보내면 재발송이 보냅니다. */
  outbox: Pick<Outbox, "publishNow">;
  registry: EscalationPhaseRegistry;
  /** 처리기가 없는 단계를 알리는 운영 알림(#80) */
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
  /** 커밋 뒤 사건 갱신 알림(#101). 없으면 알리지 않습니다. */
  notifyIncidentUpdated?: NotifyIncidentUpdated;
}

export interface EscalationTimerCommit {
  pendingIds: readonly string[];
  change: IncidentChange | null;
  /** 처리기가 커밋 뒤에 하라고 남긴 일(#105). 없으면 null */
  afterCommit: (() => Promise<void>) | null;
}

export function createEscalationTimerHandler(deps: EscalationTimerHandlerDeps): MessageHandler<null, EscalationTimerCommit> {
  const { db, outbox, registry, sendOpsAlert, logger } = deps;

  return {
    async execute(message) {
      const ref = timerOf(message);
      if (!ref) {
        throw new MalformedTimerMessageError();
      }
      // 처리기가 없는 단계: 사건을 바꾸지 않고 운영에 한 번 알린 뒤 실패로 둡니다. 키를 남기지 않고 지우지 않으므로
      // 메시지는 다시 보이다가 DLQ에 남습니다(14일). 처리기가 등록된 뒤 주기 점검(#107)이나 DLQ 처리기가 이어서 처리합니다.
      if (!registry[ref.timer.phase]) {
        const [incident] = await db
          .select({ timerPhase: incidents.timerPhase, currentStep: incidents.currentStep, timerDueAt: incidents.timerDueAt })
          .from(incidents)
          .where(eq(incidents.id, ref.incidentId))
          .limit(1);
        if (incident && isTimerCurrent(incident, ref.timer)) {
          await alertUnhandledPhase(sendOpsAlert, { incidentId: ref.incidentId, phase: ref.timer.phase, step: ref.timer.step, traceId: message.traceId });
        }
        throw new UnhandledEscalationPhaseError();
      }
      return null;
    },

    async commit(tx, message) {
      const ref = timerOf(message)!;
      const ctx = createOutboxContext(tx);
      const result = await runEscalationPhase(ctx, registry, ref);
      const fields = { traceId: message.traceId, incidentId: ref.incidentId, step: ref.timer.step, phase: ref.timer.phase };
      if (result.kind === "UNHANDLED") {
        // 처리 전 확인과 잠금 사이에 다음 동작이 바뀐 경우. 되돌리고 다시 받을 때 처음부터 판단합니다.
        throw new UnhandledEscalationPhaseError();
      }
      if (result.kind === "ADVANCED") {
        logger.info("타이머 만료 처리", fields);
        return { pendingIds: [...ctx.pendingIds], change: result.change, afterCommit: result.afterCommit ?? null };
      }
      // 이미 조치됐거나 다른 처리가 먼저 넘긴 타이머: 버립니다(키는 남김).
      logger.info("타이머를 버림", { ...fields, reason: result.reason });
      return { pendingIds: [], change: null, afterCommit: null };
    },

    async afterCommit(message, committed) {
      await outbox.publishNow(committed.pendingIds);
      if (committed.change && deps.notifyIncidentUpdated) {
        await deps.notifyIncidentUpdated({ ...committed.change, isNew: false });
      }
      if (committed.afterCommit) {
        // 이미 커밋됐으므로 실패해도 메시지 처리는 성공입니다. 놓친 일은 사건의 다음 동작과 마감을 보고 주기 점검(#107)이 이어 갑니다.
        try {
          await committed.afterCommit();
        } catch (error) {
          logger.error("타이머 처리 뒤의 후속 작업 실패", { traceId: message.traceId, incidentId: message.incidentId ?? undefined, reason: error instanceof Error ? error.name : "UNKNOWN" });
        }
      }
    },
  };
}

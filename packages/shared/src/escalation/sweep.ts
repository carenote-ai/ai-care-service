import type { EscalationPhase, Step } from "@ai-care/contracts";
import { and, asc, eq, inArray, isNotNull, lte, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { CLOSED_INCIDENT_STATUSES, incidents } from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import type { Outbox, OutboxDatabase } from "../queue/outbox.js";
import type { NotifyIncidentUpdated } from "../realtime/incident-updated.js";
import { alertUnhandledPhase, runEscalationPhase, type EscalationPhaseRegistry, type EscalationRunResult } from "./phase-registry.js";

/** 끝난 사건에서 도는 다음 동작(#135). */
const CLOSED_INCIDENT_PHASES = ["CLOSE_CHECK", "DISPATCH_CHECK"] as const satisfies readonly EscalationPhase[];

// 주기 점검 (명세 03 F-ESC-09, 이슈 #107 할 일 1~5).
// `alert.sweep_interval_sec`마다, 그리고 켜질 때 바로 한 번, 다음 동작의 마감 시각(`timer_due_at`)이 DB 시각으로 지난 사건을 찾아
// 타이머 메시지와 같은 단계별 처리기(`runEscalationPhase`)를 부릅니다. 타이머 메시지가 사라지거나 늦어도 체인이 마감 시각대로 이어집니다.
// - 점검이 여러 곳에서 동시에 돌아도: 사건 행을 잠그고(`FOR UPDATE`) 처리기가 조건부 업데이트로만 바꾸므로 한 곳만 진행하고, 다음 알림·운영 알림도 그곳만 보냅니다.
// - 처리기가 없는 다음 동작: 사건을 건드리지 않고 운영에 알립니다(같은 사건·단계는 한 번, `alertUnhandledPhase`).
// - 1차 알림이 아직 `QUEUED`여도 다시 발행하지 않고 처리기대로 2차로 넘깁니다(F-ESC-09 4번).
// - 접수되지 않은 119 접수 기록(`listUnaccepted`)은 사건 상태와 상관없이 접수만 다시 시도합니다(#292, `retryAcceptance`).
// 늦어진 사건의 규칙(10분, 24시간)은 등록표를 감싼 `withResumeRules`가 맡습니다.
//
// 명세는 긴급 워커의 점검이 타이머 메시지를 큐에 다시 넣는다고 적었지만, 여기서는 DLQ 처리기와 같이 처리 함수를 직접 부릅니다(#107 PR 본문).
// 같은 잠금·조건부 업데이트를 거치므로 결과는 같고, 메시지를 다시 넣을 때 생기는 중복 방지 키 문제(처리된 키에 막힘)가 없습니다.

export interface EscalationSweepDeps {
  db: OutboxDatabase;
  outbox: Pick<Outbox, "transaction">;
  registry: EscalationPhaseRegistry;
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
  notifyIncidentUpdated?: NotifyIncidentUpdated;
  /** 접수되지 않은 119 접수 기록의 사건 ID(#292 `listUnacceptedEmergencyCalls`). 없으면 이 일을 하지 않습니다. */
  listUnaccepted?: () => Promise<string[]>;
  /** 접수만 다시 시도합니다(#104 `retryAcceptance`). */
  retryAcceptance?: (incidentId: string) => Promise<unknown>;
  /**
   * `sweep_batch_size`: 한 번에 가져오는 사건 수(#292 조회의 기본값과 같음).
   * `sweep_max_batches`: 한 번 점검에서 가져오는 묶음 수 상한. 넘으면 다음 점검이 이어서 합니다.
   * 처리기가 바꾸지 않은 사건(마감이 그대로)은 같은 점검 안에서 다시 가져오지 않고 다음 묶음으로 넘어가, 그런 사건이 쌓여도 다른 사건을 막지 않습니다.
   */
  alert: Pick<DetectionConfig["alert"], "sweep_batch_size" | "sweep_max_batches">;
}

export interface EscalationSweepResult {
  due: number;
  advanced: number;
  unhandled: number;
  failed: number;
  retried: number;
}

/**
 * 다음 동작의 마감이 DB 시각으로 지난, 끝나지 않은 사건(마감이 이른 것부터).
 * `phases`를 주면 그 다음 동작만(`only`) 또는 그 밖의 다음 동작만(`except`) 찾고, `excludeIds`의 사건은 뺍니다.
 */
export async function findDueIncidents(
  db: Pick<OutboxDatabase, "select">,
  options: { limit: number; phases?: { only?: readonly EscalationPhase[]; except?: readonly EscalationPhase[] }; excludeIds?: readonly string[] },
): Promise<string[]> {
  // 끝난 사건은 보지 않습니다. 다만 닫은 뒤 확인·출동 확인(#135)은 끝난 사건의 다음 동작이라 함께 봅니다:
  // 다음 동작이 `CLOSE_CHECK`·`DISPATCH_CHECK`이거나, 출동 확인 끝의 119 보류(`call_hold_reason` `DISPATCH_NO_REPLY`)의 보류·재확인입니다.
  const openOrClosedCheck = or(
    notInArray(incidents.status, [...CLOSED_INCIDENT_STATUSES]),
    inArray(incidents.timerPhase, [...CLOSED_INCIDENT_PHASES]),
    eq(incidents.callHoldReason, "DISPATCH_NO_REPLY"),
  ) as SQL;
  const conditions: SQL[] = [isNotNull(incidents.timerPhase), lte(incidents.timerDueAt, sql`now()`), openOrClosedCheck];
  if (options.phases?.only) {
    conditions.push(options.phases.only.length > 0 ? inArray(incidents.timerPhase, [...options.phases.only]) : sql`false`);
  }
  if (options.phases?.except && options.phases.except.length > 0) {
    conditions.push(notInArray(incidents.timerPhase, [...options.phases.except]));
  }
  if (options.excludeIds && options.excludeIds.length > 0) {
    conditions.push(notInArray(incidents.id, [...options.excludeIds]));
  }
  const rows = await db
    .select({ id: incidents.id })
    .from(incidents)
    .where(and(...conditions))
    .orderBy(asc(incidents.timerDueAt))
    .limit(options.limit);
  return rows.map((row) => row.id);
}

/** 점검 한 번. 사건마다 따로 트랜잭션을 열어 한 사건의 실패가 다른 사건을 막지 않습니다. */
export async function sweepDueIncidents(deps: EscalationSweepDeps): Promise<EscalationSweepResult> {
  const { logger } = deps;
  const result: EscalationSweepResult = { due: 0, advanced: 0, unhandled: 0, failed: 0, retried: 0 };
  const handled = new Set<string>();
  const runOne = async (incidentId: string): Promise<void> => {
    handled.add(incidentId);
    result.due += 1;
    try {
      const run = await deps.outbox.transaction((ctx) => runEscalationPhase(ctx, deps.registry, { incidentId }));
      await afterRun(deps, incidentId, run, result);
    } catch (error) {
      result.failed += 1;
      logger.error("주기 점검에서 사건 처리 실패, 다음 점검에서 다시 함", { incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  };

  // 처리기가 있는 다음 동작. 바꾸지 못한 사건(마감 그대로)은 이번 점검에서 다시 가져오지 않고 다음 묶음으로 넘어갑니다.
  const registered = Object.keys(deps.registry) as EscalationPhase[];
  const limit = deps.alert.sweep_batch_size;
  for (let batch = 0; batch < deps.alert.sweep_max_batches; batch += 1) {
    const due = await findDueIncidents(deps.db, { limit, phases: { only: registered }, excludeIds: [...handled] });
    for (const incidentId of due) {
      await runOne(incidentId);
    }
    if (due.length < limit) {
      break;
    }
  }
  // 처리기가 없는 다음 동작은 따로 한 묶음만 봅니다(운영 알림은 사건·단계마다 한 번). 이런 사건이 쌓여도 위 사건을 막지 않습니다.
  for (const incidentId of await findDueIncidents(deps.db, { limit, phases: { except: registered } })) {
    await runOne(incidentId);
  }

  if (deps.listUnaccepted && deps.retryAcceptance) {
    for (const incidentId of await deps.listUnaccepted()) {
      // 이번 점검에서 `CALL_RETRY` 처리기가 이미 접수를 다시 시도한 사건은 건너뜁니다(겹쳐 불러도 호출은 한 번이지만 쓸데없는 조회를 줄임).
      if (handled.has(incidentId)) {
        continue;
      }
      try {
        await deps.retryAcceptance(incidentId);
        result.retried += 1;
      } catch (error) {
        result.failed += 1;
        logger.error("주기 점검에서 119 접수 재시도 실패, 다음 점검에서 다시 함", { incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
      }
    }
  }
  return result;
}

async function afterRun(deps: EscalationSweepDeps, incidentId: string, run: EscalationRunResult, result: EscalationSweepResult): Promise<void> {
  if (run.kind === "UNHANDLED") {
    result.unhandled += 1;
    await alertUnhandledPhase(deps.sendOpsAlert, { incidentId, phase: run.phase, step: run.step, traceId: run.traceId });
    return;
  }
  if (run.kind !== "ADVANCED") {
    return;
  }
  result.advanced += 1;
  deps.logger.info("주기 점검이 사건을 이어 감", { traceId: run.change.traceId, incidentId, phase: run.phase, step: run.change.step as Step | null });
  if (deps.notifyIncidentUpdated) {
    await deps.notifyIncidentUpdated({ ...run.change, isNew: false });
  }
  if (run.afterCommit) {
    // 이미 커밋됐으므로 실패해도 사건은 넘어간 상태입니다. 놓친 일은 사건의 다음 동작과 마감을 보고 다음 점검이 이어 갑니다.
    try {
      await run.afterCommit();
    } catch (error) {
      deps.logger.error("주기 점검 뒤의 후속 작업 실패", { traceId: run.change.traceId, incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  }
}

export interface EscalationSweeper {
  stop(): Promise<void>;
}

/** 켜질 때 바로 한 번, 그 뒤 `intervalSec`마다 점검합니다. 앞 점검이 끝나지 않았으면 이번 차례는 건너뜁니다. */
export function startEscalationSweep(deps: EscalationSweepDeps & { intervalSec: number }): EscalationSweeper {
  let isRunning = false;
  let current: Promise<void> = Promise.resolve();
  const tick = (): void => {
    if (isRunning) {
      return;
    }
    isRunning = true;
    current = sweepDueIncidents(deps)
      .then(() => undefined)
      .catch((error: unknown) => {
        deps.logger.error("주기 점검 실패", { reason: error instanceof Error ? error.name : "UNKNOWN" });
      })
      .finally(() => {
        isRunning = false;
      });
  };
  tick();
  const timer = setInterval(tick, deps.intervalSec * 1000);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await current;
    },
  };
}

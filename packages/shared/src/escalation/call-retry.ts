import type { Step } from "@ai-care/contracts";
import { and, eq, isNotNull } from "drizzle-orm";
import { emergencyCalls, incidents } from "../db/schema/index.js";
import type { DetectionConfig } from "../config/schema.js";
import type { EscalationPhaseRegistry, PhaseHandlerInput, PhaseHandlerResult } from "./phase-registry.js";
import { secondsAfter } from "./timers.js";

// `CALL_RETRY` 처리기 (명세 03 F-ESC-09 다음 동작 표 "119로 넘어갔으나 접수 결과가 없음", 이슈 #107 할 일 1).
// 119로 넘어갔지만 접수 결과가 없는 사건(#104가 다음 동작을 `CALL_RETRY`로 둠)은 접수만 다시 시도합니다.
// 접수는 웹훅을 부르는 외부 호출이라 잠금을 쥔 채 하지 않고 커밋한 뒤에 부릅니다. `retryAcceptance`가 사건 행을 다시 잡고(`claim`)
// 접수 기록이 사건당 하나라는 조건으로 중복을 막으므로, 타이머 메시지와 주기 점검이 겹쳐 불러도 호출은 한 번입니다.
// 다시 실패하면 #104가 다음 마감을 다시 잡습니다.
// 접수가 아무것도 바꾸지 못해도(119 접수 함수가 꺼짐, 다른 곳이 호출 중) 같은 사건을 점검마다 붙잡지 않게, 부르기 전에 안전 마감을 미룹니다.
// 이미 접수된 기록이면 다음 동작을 비우고 끝냅니다.

export interface CallRetryHandlerDeps {
  /** `call_retry_safety_sec`: 접수를 다시 시도한 뒤 다음 시도까지의 여유(초). 큐 가시성(`EMERGENCY_QUEUE_VISIBILITY_SEC`)과 같게 둡니다. */
  alert: Pick<DetectionConfig["alert"], "call_retry_safety_sec">;
  /** #104 `EmergencyCall.retryAcceptance`. 119 접수 함수가 켜져 있지 않으면 아무것도 하지 않는 함수를 넘깁니다. */
  retryAcceptance: (incidentId: string) => Promise<unknown>;
}

export function createCallRetryHandlers(deps: CallRetryHandlerDeps): EscalationPhaseRegistry {
  return {
    CALL_RETRY: async ({ ctx, incident, now }: PhaseHandlerInput): Promise<PhaseHandlerResult> => {
      if (incident.status !== "ESCALATED_119") {
        return { kind: "NO_CHANGE", reason: "NOT_ESCALATED" };
      }
      const onlyRetry = and(eq(incidents.id, incident.id), eq(incidents.status, "ESCALATED_119"), eq(incidents.timerPhase, "CALL_RETRY"));
      const [accepted] = await ctx.tx
        .select({ id: emergencyCalls.id })
        .from(emergencyCalls)
        .where(and(eq(emergencyCalls.incidentId, incident.id), isNotNull(emergencyCalls.acceptedAt)))
        .limit(1);
      if (accepted) {
        await ctx.tx.update(incidents).set({ timerPhase: null, timerDueAt: null }).where(onlyRetry);
        return { kind: "NO_CHANGE", reason: "ALREADY_ACCEPTED" };
      }
      await ctx.tx.update(incidents).set({ timerDueAt: secondsAfter(now, deps.alert.call_retry_safety_sec) }).where(onlyRetry);
      return {
        kind: "ADVANCED",
        change: {
          incidentId: incident.id,
          recipientId: incident.recipientId,
          status: incident.status,
          step: (incident.currentStep as Step | null) ?? null,
          updatedAt: now,
          traceId: incident.traceId,
        },
        afterCommit: async () => {
          await deps.retryAcceptance(incident.id);
        },
      };
    },
  };
}

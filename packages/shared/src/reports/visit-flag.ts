import { and, eq, sql } from "drizzle-orm";
import * as schema from "../db/schema/index.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import type { Outbox, OutboxDatabase } from "../queue/outbox.js";
import { findAssignedSocialWorkers } from "./notify.js";
import type { VisitLogChangedHook } from "./visit-log-changed.js";

// 입력 기반 규칙 알림 (명세 04 F-VLOG-07, 이슈 #187). 판단은 LLM이 아니라 이 코드가 하고, 알림은 일반 채널(`VISIT_FLAG`)입니다.
// 대시보드의 "주의"·`VISIT_FLAG` 배지(#161)도 같은 규칙(`visitFlagReasonsOf`)을 씁니다.
// 리포트의 이상 소견 표시(F-RPT-01)는 #116의 `detectAnomalies`가 기록 값으로 따로 합니다.

const { notifications, visitLogs } = schema;

/**
 * "전화 미수신 2회 이상" 기준(명세 04 F-VLOG-07 표, F-MON-01 상태 규칙 표).
 * 명세 표에 적힌 값인데 `config/detection.yaml`에 이 값의 키가 없어 키를 지어내지 않고 상수로 둡니다(#161에서 둔 값을 옮김, PR 본문 "확인이 필요한 점").
 */
export const VISIT_FLAG_MISSED_CALL_COUNT = 2;

/** 명세 F-VLOG-07 표의 세 조건. */
export type VisitFlagReason = "CRISIS_MENTION" | "MISSED_CALLS" | "VOICE_ABNORMAL";

/** 규칙에 쓰는 기록 값(정서, 미수신 횟수, 음성 이상). */
export interface VisitFlagFact {
  emotion: string | null;
  missedCallCount: number | null;
  voiceAbnormality: string | null;
}

/** 맞은 조건을 표 순서로 돌려줍니다. 음성 이상은 "없음"(`NONE`)이 아닌 값(발음 어눌·반응 지연·기타)입니다. */
export function visitFlagReasonsOf(log: VisitFlagFact): VisitFlagReason[] {
  const reasons: VisitFlagReason[] = [];
  if (log.emotion === "CRISIS_MENTION") reasons.push("CRISIS_MENTION");
  if (log.missedCallCount !== null && log.missedCallCount >= VISIT_FLAG_MISSED_CALL_COUNT) reasons.push("MISSED_CALLS");
  if (log.voiceAbnormality !== null && log.voiceAbnormality !== "NONE") reasons.push("VOICE_ABNORMAL");
  return reasons;
}

/**
 * 알림 본문. 미수신·음성 이상은 명세 표의 "내용" 그대로입니다. 위기 언급은 표에 문구가 없어("즉시 알림") 이 이슈에서 정한 문구입니다.
 * 이름·메모는 넣지 않습니다.
 */
export const VISIT_FLAG_TEXT: Record<VisitFlagReason, string> = {
  CRISIS_MENTION: "정서에 '위기 언급'이 기록되었습니다",
  MISSED_CALLS: "미수신 2회, 방문 전환 검토",
  VOICE_ABNORMAL: "방문 전환 검토",
};

const VISIT_FLAG_TITLE = "확인이 필요한 안부확인 기록이 있습니다";

/** 새로 확정되거나 고친 확정 기록만 봅니다. 취소·대체된 기록은 알리지 않습니다. */
const FLAGGED_KINDS = new Set(["CREATED", "CONFIRMED", "UPDATED"]);

/**
 * "기록 변경" 자리에 붙이는 규칙 알림. 기록이 지금 확정(`CONFIRMED`) 상태이고 규칙에 맞으면 배정 사회복지사마다 `VISIT_FLAG`를 만듭니다.
 * 같은 기록에는 사회복지사마다 한 번만 보냅니다(고쳐서 다시 와도, 동시에 와도). 알림을 누르면 그 기록의 `ST-050`이 열리도록 `visitLogId`를 싣습니다.
 */
export function createVisitFlagHook(deps: { db: OutboxDatabase; outbox: Pick<Outbox, "transaction"> }): VisitLogChangedHook {
  return async (change) => {
    if (!FLAGGED_KINDS.has(change.kind)) {
      return;
    }
    const [log] = await deps.db
      .select({ status: visitLogs.status, emotion: visitLogs.emotion, missedCallCount: visitLogs.missedCallCount, voiceAbnormality: visitLogs.voiceAbnormality })
      .from(visitLogs)
      .where(eq(visitLogs.id, change.visitLogId))
      .limit(1);
    if (!log || log.status !== "CONFIRMED") {
      return;
    }
    const reasons = visitFlagReasonsOf(log);
    if (reasons.length === 0) {
      return;
    }
    const body = reasons.map((reason) => VISIT_FLAG_TEXT[reason]).join(" / ");
    await deps.outbox.transaction(async (ctx) => {
      // 여러 기록이 같은 순서로 잠그도록 정렬합니다(교착 방지).
      for (const userId of (await findAssignedSocialWorkers(ctx.tx, change.recipientId)).sort()) {
        await ctx.tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`VISIT_FLAG:${userId}:${change.visitLogId}`}, 0))`);
        const [sent] = await ctx.tx
          .select({ id: notifications.id })
          .from(notifications)
          .where(and(eq(notifications.userId, userId), eq(notifications.type, "VISIT_FLAG"), eq(notifications.visitLogId, change.visitLogId)))
          .limit(1);
        if (!sent) {
          await requestGeneralNotification(ctx, {
            userId,
            type: "VISIT_FLAG",
            reference: { kind: "visitLog", id: change.visitLogId },
            traceId: change.traceId,
            content: { title: VISIT_FLAG_TITLE, body },
          });
        }
      }
    });
  };
}

/** 여러 "기록 변경" 자리를 차례로 부릅니다. 하나가 실패해도 나머지는 부르고, 끝난 뒤 첫 실패를 다시 던집니다. */
export function combineVisitLogChangedHooks(...hooks: VisitLogChangedHook[]): VisitLogChangedHook {
  return async (change) => {
    let failure: unknown;
    let failed = false;
    for (const hook of hooks) {
      try {
        await hook(change);
      } catch (error) {
        if (!failed) {
          failure = error;
          failed = true;
        }
      }
    }
    if (failed) {
      throw failure;
    }
  };
}

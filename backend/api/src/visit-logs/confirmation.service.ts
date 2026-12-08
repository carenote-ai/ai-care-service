import type { Role, VisitLogConfirmationResponse } from "@ai-care/contracts";
import { appErrorOf, validationFailed, type Logger } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { findProblemsForConfirmation } from "@ai-care/shared/documents";
import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { assertRecipientAccess } from "../auth/assignment.js";

// 추출 결과 확인 완료 `POST /visit-logs/{visitLogId}/confirmation` (명세 04 F-VLOG-04, 이슈 #152 중간발표 범위 6번).
// 올린 생활지원사 본인만. 입력 항목 정의로 다시 검증해 필수 항목이 비면 400(필드별 사유)으로 거부하고, 통과하면 조건부 업데이트로 `DRAFT` → `CONFIRMED`입니다.
// 바뀐 행이 0이면(이미 확정·취소됨, 동시 요청) 409입니다. 확인 전(`DRAFT`) 기록은 확정 기록 조회와 일일 리포트에 나오지 않습니다.
// 중복 처리(`VISIT_LOG_DUPLICATE`, `duplicateResolution`)·`PATCH`·취소·"기록 변경" 자리는 #114 몫입니다.

const { visitLogs } = schema;

export interface ConfirmationDeps {
  db: NodePgDatabase<typeof schema>;
  logger: Logger;
}

interface Actor {
  userId: string;
  role: Role;
}

/** `time` 칸은 `HH:mm:ss`로 읽히므로 `HH:mm`으로 줄입니다. */
const hhmm = (value: string | null): string | null => (value === null ? null : value.slice(0, 5));

export function createConfirmationService(deps: ConfirmationDeps) {
  const { db, logger } = deps;

  async function confirm(actor: Actor, visitLogId: string, traceId: string): Promise<VisitLogConfirmationResponse> {
    const [log] = await db.select().from(visitLogs).where(eq(visitLogs.id, visitLogId)).limit(1);
    // 없는 기록과 남의 기록은 같은 403으로 답합니다.
    if (!log || log.careWorkerId !== actor.userId) {
      throw appErrorOf("RECIPIENT_NOT_ASSIGNED");
    }
    await assertRecipientAccess(db, actor, log.recipientId);
    if (log.status !== "DRAFT") {
      throw appErrorOf("REPORT_STATUS_CONFLICT", { status: log.status }, "이미 확인했거나 취소된 기록입니다.");
    }
    const problems = findProblemsForConfirmation({
      visitDate: log.visitDate,
      startTime: hhmm(log.startTime),
      endTime: hhmm(log.endTime),
      serviceType: log.serviceType as "VISIT" | "PHONE" | null,
      health: log.health as never,
      mealStatus: log.mealStatus as never,
      mealCount: log.mealCount,
      medication: log.medication as never,
      emotion: log.emotion as never,
      specialNote: log.specialNote as never,
      memo: log.memo,
      callResult: log.callResult as never,
      missedCallCount: log.missedCallCount,
    });
    if (problems.length > 0) {
      throw validationFailed(problems.map((problem) => ({ field: problem.field, reason: problem.reason })));
    }
    const [done] = await db
      .update(visitLogs)
      .set({ status: "CONFIRMED", confirmedAt: new Date() })
      .where(and(eq(visitLogs.id, visitLogId), eq(visitLogs.status, "DRAFT")))
      .returning({ confirmedAt: visitLogs.confirmedAt });
    if (!done?.confirmedAt) {
      throw appErrorOf("REPORT_STATUS_CONFLICT", { status: "CHANGED" }, "이미 확인했거나 취소된 기록입니다.");
    }
    logger.info("안부확인 기록 확인 완료", { traceId, visitLogId });
    return { visitLogId, status: "CONFIRMED", confirmedAt: done.confirmedAt.toISOString(), duplicateResolution: null, supersededVisitLogId: null, discardedVisitLogId: null };
  }

  return { confirm };
}

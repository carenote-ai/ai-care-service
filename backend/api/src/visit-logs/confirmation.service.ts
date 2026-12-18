import {
  PHONE_ONLY_FIELDS,
  VISIT_ONLY_FIELDS,
  applyVisitLogDefaults,
  type DuplicateResolution,
  type Role,
  type VisitLogConfirmationResponse,
} from "@ai-care/contracts";
import { appErrorOf, createAuditLog, validationFailed, type Logger } from "@ai-care/shared";
import { createAuditStore, schema } from "@ai-care/shared/db";
import { findProblemsForConfirmation } from "@ai-care/shared/documents";
import { onVisitLogChanged, type VisitLogChange, type VisitLogChangedHook } from "@ai-care/shared/reports";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { assertRecipientAccess } from "../auth/assignment.js";
import * as repo from "./visit-logs.repository.js";
import { assertDateOpen, fieldsOf, markAddressIfNeeded, resolveDuplicate, supersede } from "./visit-logs.service.js";

// 추출 결과 확인 완료 `POST /visit-logs/{visitLogId}/confirmation` (명세 04 F-VLOG-04·05, 이슈 #152 중간발표 범위 6번, #114 할 일 7).
// 올린 생활지원사 본인만. 입력 항목 정의의 조건 규칙으로 다시 검증해 필수 항목이 비면 400(필드별 사유)으로 거부하고, 통과하면 조건부 업데이트로 `DRAFT` → `CONFIRMED`입니다.
// 바뀐 행이 0이면(이미 확정·취소됨, 동시 요청) 409입니다. 확인 전(`DRAFT`) 기록은 확정 기록 조회와 일일 리포트에 나오지 않습니다.
// 같은 대상자·같은 날짜의 확정 기록이 있으면 폼 저장과 같은 409 `VISIT_LOG_DUPLICATE`이고, 본문 `duplicateResolution`으로 다시 보냅니다(#114).
// `KEEP_EXISTING`이면 추출 초안을 `CANCELLED`로 두고, 취소 API처럼 감사 로그(`VISIT_LOG_CANCELLED`)를 같은 트랜잭션에 남깁니다(부록 B 211번).
// 제공 형태에 맞지 않는 칸(방문 기록의 음성 이상 등)은 LLM이 채웠어도 `CW-031`이 숨겨 사람이 고칠 수 없으므로, 확인 완료 때 `null`로 비우고 확정합니다.
// AI가 채운 원래 값은 `extracted_values`에 그대로 남습니다(정확도 측정용).

/** 제공 형태 밖 칸. 제공 형태를 모르면 비우지 않습니다. */
function outOfScopeFields(serviceType: string | null): readonly string[] {
  if (serviceType === "VISIT") return PHONE_ONLY_FIELDS;
  if (serviceType === "PHONE") return VISIT_ONLY_FIELDS;
  return [];
}

export interface ConfirmationDeps {
  db: NodePgDatabase<typeof schema>;
  logger: Logger;
  /** "기록 변경" 자리(#114 할 일 6). 기본은 아무것도 하지 않는 함수입니다. */
  onChanged?: VisitLogChangedHook;
}

interface Actor {
  userId: string;
  role: Role;
}

const statusConflict = () => appErrorOf("REPORT_STATUS_CONFLICT", { status: "CHANGED" }, "이미 확인했거나 취소된 기록입니다.");

export function createConfirmationService(deps: ConfirmationDeps) {
  const { db, logger } = deps;
  const onChanged = deps.onChanged ?? onVisitLogChanged;

  async function confirm(actor: Actor, visitLogId: string, traceId: string, duplicateResolution: DuplicateResolution | null = null): Promise<VisitLogConfirmationResponse> {
    const log = await repo.findVisitLog(db, visitLogId);
    // 없는 기록과 남의 기록은 같은 403으로 답합니다.
    if (!log || log.careWorkerId !== actor.userId) {
      throw appErrorOf("RECIPIENT_NOT_ASSIGNED");
    }
    await assertRecipientAccess(db, actor, log.recipientId);
    if (log.status !== "DRAFT") {
      throw appErrorOf("REPORT_STATUS_CONFLICT", { status: log.status }, "이미 확인했거나 취소된 기록입니다.");
    }
    const cleared = Object.fromEntries(outOfScopeFields(log.serviceType).map((name) => [name, null]));
    const fields = applyVisitLogDefaults({ ...fieldsOf(log), ...cleared });
    const problems = findProblemsForConfirmation(fields);
    if (problems.length > 0) {
      throw validationFailed(problems.map((problem) => ({ field: problem.field, reason: problem.reason })));
    }

    const outcome = await db.transaction(async (tx) => {
      const { existing, applied } = await resolveDuplicate(tx, log.recipientId, log.visitDate, duplicateResolution);
      if (existing && applied === "KEEP_EXISTING") {
        if (!(await repo.updateVisitLogIfStatus(tx, visitLogId, "DRAFT", { status: "CANCELLED" }))) throw statusConflict();
        await createAuditLog({ store: createAuditStore(tx) }).record({
          action: "VISIT_LOG_CANCELLED",
          actor: { type: "USER", id: actor.userId },
          targetId: log.recipientId,
          result: "SUCCESS",
          detail: { visitLogId, status: "DRAFT", duplicateResolution: "KEEP_EXISTING", existingVisitLogId: existing.id },
          traceId,
        });
        return { kept: existing, confirmed: undefined, superseded: undefined, applied };
      }
      // 승인된 날짜에는 확정 기록을 더하거나 바꾸지 않습니다(#895). "기존 기록 유지"는 초안만 닫아 위에서 끝납니다.
      await assertDateOpen(tx, log.recipientId, log.visitDate, { status: log.status, changesConfirmed: true });
      const confirmed = await repo.updateVisitLogIfStatus(tx, visitLogId, "DRAFT", { ...cleared, status: "CONFIRMED", confirmedAt: new Date(), mealCount: fields.mealCount });
      if (!confirmed?.confirmedAt) throw statusConflict();
      if (existing && applied === "REPLACE") await supersede(tx, existing, visitLogId);
      await markAddressIfNeeded(tx, log.recipientId, fields.addressConfirmed);
      return { kept: undefined, confirmed, superseded: applied === "REPLACE" ? existing : undefined, applied };
    });

    if (outcome.kept) {
      logger.info("안부확인 중복: 기존 기록 유지, 추출 초안 취소", { traceId, visitLogId, existingVisitLogId: outcome.kept.id });
      return {
        visitLogId: outcome.kept.id,
        status: "CONFIRMED",
        confirmedAt: (outcome.kept.confirmedAt ?? outcome.kept.createdAt).toISOString(),
        duplicateResolution: outcome.applied,
        supersededVisitLogId: null,
        discardedVisitLogId: visitLogId,
      };
    }
    const confirmed = outcome.confirmed!;
    logger.info("안부확인 기록 확인 완료", { traceId, visitLogId, duplicateResolution: outcome.applied });
    const base = { recipientId: log.recipientId, visitDate: log.visitDate, actorUserId: actor.userId, traceId };
    const changes: VisitLogChange[] = [{ kind: "CONFIRMED", visitLogId, ...base }];
    if (outcome.superseded) changes.push({ kind: "SUPERSEDED", visitLogId: outcome.superseded.id, ...base });
    for (const change of changes) {
      try {
        await onChanged(change);
      } catch (error) {
        logger.warn("안부확인 기록 변경 후속 처리 실패", { traceId, visitLogId: change.visitLogId, kind: change.kind, err: error });
      }
    }
    return {
      visitLogId,
      status: "CONFIRMED",
      confirmedAt: confirmed.confirmedAt!.toISOString(),
      duplicateResolution: outcome.applied,
      supersededVisitLogId: outcome.superseded?.id ?? null,
      discardedVisitLogId: null,
    };
  }

  return { confirm };
}

import { AdminSensitiveViewDetail } from "@ai-care/contracts";
import { AuditDetailError, appErrorOf, type AuditLog } from "@ai-care/shared";

// 관리자 민감 항목 펼치기의 감사 로그 (명세 06장 2-5, 부록 B 112번, 이슈 #154).
// 보고서·안부확인 펼치기가 같이 씁니다. 부르는 쪽은 펼친 값을 읽은 트랜잭션의 감사 로그(`createAuditStore(tx)`)를 넘깁니다.
// 기록이 실패하면 던지고, 트랜잭션이 되돌아가 가리지 않은 값을 돌려주지 않습니다.
// 사유·펼친 값은 로그에 남기지 않습니다. 오류에도 사유를 싣지 않습니다.

export interface SensitiveViewEntry {
  action: "ADMIN_REPORT_VIEWED" | "ADMIN_VISIT_LOG_VIEWED";
  actorId: string;
  /** 보고서는 보고서 ID, 안부확인은 대상자 ID(동작 코드의 대상 종류가 `RECIPIENT`) */
  targetId: string;
  reason: string;
  items: readonly string[];
  visitLogId?: string;
  traceId: string;
}

export async function recordSensitiveView(audit: AuditLog, entry: SensitiveViewEntry): Promise<void> {
  const detail = AdminSensitiveViewDetail.parse({
    via: "SENSITIVE_VIEW",
    reason: entry.reason,
    items: [...entry.items],
    ...(entry.visitLogId ? { visitLogId: entry.visitLogId } : {}),
  });
  try {
    await audit.record({ action: entry.action, actor: { type: "USER", id: entry.actorId }, targetId: entry.targetId, result: "SUCCESS", detail, traceId: entry.traceId });
  } catch (error) {
    // 사유에 전화번호 모양이 있으면 감사 로그가 받지 않습니다(개인정보 값 금지). 펼치지 않고 사유를 고치라고 알립니다.
    if (error instanceof AuditDetailError) throw appErrorOf("VALIDATION_FAILED", { fields: [{ field: "reason", reason: "PERSONAL_INFO" }] }, "사유에 전화번호 같은 개인정보를 넣지 말아 주세요.");
    throw error;
  }
}

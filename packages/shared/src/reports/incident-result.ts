import { and, eq } from "drizzle-orm";
import * as schema from "../db/schema/index.js";
import type { DbExecutor } from "../queue/outbox.js";
import { buildIncidentResult } from "./incident-content.js";

// 사건 보고서의 결과 확인(구성 7)을 사건의 지금 값으로 맞추는 함수 (이슈 #159). LLM을 부르지 않아 API도 가져다 쓸 수 있습니다.

const { incidents, reports, users } = schema;

/** 결과 확인(구성 7)에 쓰는 사건의 지금 값. */
export async function readIncidentResultSource(db: DbExecutor, incidentId: string) {
  const [row] = await db
    .select({
      isTest: incidents.isTest,
      outcome: incidents.outcome,
      falseAlarmReason: incidents.falseAlarmReason,
      closeMethod: incidents.closeMethod,
      closedAt: incidents.closedAt,
      closerName: users.name,
    })
    .from(incidents)
    .leftJoin(users, eq(users.id, incidents.closedBy))
    .where(eq(incidents.id, incidentId));
  return row ?? null;
}

/**
 * 결과 분류를 저장한 트랜잭션에서 부릅니다. 검토 대기 중인 사건 보고서의 결과 확인(구성 7)을 지금 값으로 다시 채워,
 * 승인 뒤 전달본에 "분류 전"이 남지 않게 합니다. 승인된 보고서는 고치지 않습니다.
 */
export async function refreshIncidentReportResult(tx: DbExecutor, incidentId: string): Promise<void> {
  const [report] = await tx
    .select({ id: reports.id, content: reports.content, isTest: reports.isTest })
    .from(reports)
    .where(and(eq(reports.incidentId, incidentId), eq(reports.status, "PENDING_REVIEW")))
    .for("update");
  const source = report?.content ? await readIncidentResultSource(tx, incidentId) : null;
  if (!report || !source) {
    return;
  }
  await tx
    .update(reports)
    .set({ content: { ...(report.content as object), result: buildIncidentResult({ ...source, isTest: source.isTest || report.isTest }) } })
    .where(eq(reports.id, report.id));
}

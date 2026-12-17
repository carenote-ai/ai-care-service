import { eq } from "drizzle-orm";
import { emergencyCalls, incidentActions, incidents } from "../db/schema/index.js";
import type { DbExecutor, OutboxDatabase } from "../queue/outbox.js";

/** 사건의 조치 현황을 정하는 값(`decideIncidentHandling`의 입력) */
export async function findHandlingSource(db: OutboxDatabase | DbExecutor, incidentId: string) {
  const [incident] = await db
    .select({ status: incidents.status, recheckResult: incidents.recheckResult })
    .from(incidents)
    .where(eq(incidents.id, incidentId))
    .limit(1);
  const [call] = await db.select({ trigger: emergencyCalls.trigger }).from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId)).limit(1);
  const actions = await db.select({ actionType: incidentActions.actionType }).from(incidentActions).where(eq(incidentActions.incidentId, incidentId));
  return incident
    ? { ...incident, emergencyTrigger: call?.trigger ?? null, actionTypes: actions.map((row) => row.actionType) }
    : null;
}

import type { IncidentStatus } from "@ai-care/contracts";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";

// 관리자 모의 낙상(F-ADM-05)의 DB 접근. 로직 없이 조회만 합니다.
const { devices, incidents, recipients } = schema;

/** 모의 낙상에서 "끝나지 않은 사건"으로 보는 상태 (F-ADM-05 8번, 명세 1장 4-1). */
export const MOCK_FALL_OPEN_STATUSES = ["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"] as const satisfies readonly IncidentStatus[];

/** 대상 기기의 조건(F-ADM-05 3번): 시뮬레이터 기기, "데모 모드 허용" 켜짐, 기기·대상자 `ACTIVE`, 폐기되지 않음. */
const isTarget = and(
  eq(devices.isSimulator, true),
  eq(devices.isDemoModeAllowed, true),
  eq(devices.status, "ACTIVE"),
  isNull(devices.revokedAt),
  eq(recipients.status, "ACTIVE"),
);

export interface MockFallTargetRow {
  deviceId: string;
  recipientId: string;
  label: string;
  recipientCode: string;
}

export async function listTargets(db: DbExecutor): Promise<MockFallTargetRow[]> {
  return db
    .select({ deviceId: devices.id, recipientId: devices.recipientId, label: devices.label, recipientCode: recipients.recipientCode })
    .from(devices)
    .innerJoin(recipients, eq(recipients.id, devices.recipientId))
    .where(isTarget)
    .orderBy(asc(recipients.recipientCode), asc(devices.label), asc(devices.id));
}

/** 대상 기기이면 그 행, 아니면(없는 기기 포함) `null`. */
export async function findTarget(db: DbExecutor, deviceId: string): Promise<MockFallTargetRow | null> {
  const [row] = await db
    .select({ deviceId: devices.id, recipientId: devices.recipientId, label: devices.label, recipientCode: recipients.recipientCode })
    .from(devices)
    .innerJoin(recipients, eq(recipients.id, devices.recipientId))
    .where(and(eq(devices.id, deviceId), isTarget))
    .limit(1);
  return row ?? null;
}

/** 대상자마다 끝나지 않은 사건 하나(가장 최근 것)의 ID. 없는 대상자는 결과에 없습니다. */
export async function findOpenIncidentIds(db: DbExecutor, recipientIds: readonly string[]): Promise<Map<string, string>> {
  if (recipientIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .select({ id: incidents.id, recipientId: incidents.recipientId })
    .from(incidents)
    .where(and(inArray(incidents.recipientId, [...recipientIds]), inArray(incidents.status, [...MOCK_FALL_OPEN_STATUSES])))
    .orderBy(desc(incidents.detectedAt));
  const byRecipient = new Map<string, string>();
  for (const row of rows) {
    if (!byRecipient.has(row.recipientId)) {
      byRecipient.set(row.recipientId, row.id);
    }
  }
  return byRecipient;
}

export async function findIncidentSummary(db: DbExecutor, incidentId: string): Promise<{ displayNo: string; status: IncidentStatus } | null> {
  const [row] = await db.select({ displayNo: incidents.displayNo, status: incidents.status }).from(incidents).where(eq(incidents.id, incidentId)).limit(1);
  return row ?? null;
}

import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";

// 모의 119 접수 내역이 읽는 쿼리 (명세 03 F-ESC-07, 02 F-ADM-02, 이슈 #137). 읽기만 하고 접수 기록을 고치거나 지우지 않습니다.
// 신고 내용(`payload_enc`)은 한 건 조회에서만 암호문 그대로 읽고, 복호화는 서비스가 합니다.

const { emergencyCalls, incidents, recipients } = schema;

const listColumns = {
  id: emergencyCalls.id,
  createdAt: emergencyCalls.createdAt,
  /** 커서용. DB의 마이크로초까지 그대로 담아 같은 밀리초의 줄이 빠지거나 겹치지 않게 합니다. */
  createdAtKey: sql<string>`to_char(${emergencyCalls.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  trigger: emergencyCalls.trigger,
  result: emergencyCalls.result,
  sentAt: emergencyCalls.sentAt,
  acceptedAt: emergencyCalls.acceptedAt,
  acceptNo: emergencyCalls.acceptNo,
  retryCount: emergencyCalls.retryCount,
  recoveryNotifiedAt: emergencyCalls.recoveryNotifiedAt,
  incidentId: incidents.id,
  displayNo: incidents.displayNo,
  incidentType: incidents.type,
  incidentStatus: incidents.status,
  isTest: incidents.isTest,
  detectedAt: incidents.detectedAt,
  recipientId: recipients.id,
  recipientName: recipients.name,
  agencyId: recipients.agencyId,
} as const;

export type EmergencyCallRow = Awaited<ReturnType<typeof listEmergencyCallRows>>[number];

export interface EmergencyCallListFilter {
  /** 관리자의 기관. `null`이면 모든 기관 */
  agencyId: string | null;
  incidentId?: string;
  after?: { t: string; id: string };
  limit: number;
}

/** 접수 기록이 생긴 시각의 최신순. `limit + 1`줄을 읽어 다음 쪽이 있는지 봅니다. */
export async function listEmergencyCallRows(db: DbExecutor, filter: EmergencyCallListFilter) {
  const conditions: SQL[] = [];
  if (filter.agencyId !== null) conditions.push(eq(recipients.agencyId, filter.agencyId));
  if (filter.incidentId) conditions.push(eq(emergencyCalls.incidentId, filter.incidentId));
  if (filter.after) conditions.push(sql`(${emergencyCalls.createdAt}, ${emergencyCalls.id}) < (${filter.after.t}::timestamptz, ${filter.after.id}::uuid)`);
  return db
    .select(listColumns)
    .from(emergencyCalls)
    .innerJoin(incidents, eq(incidents.id, emergencyCalls.incidentId))
    .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
    .where(and(...conditions))
    .orderBy(desc(emergencyCalls.createdAt), desc(emergencyCalls.id))
    .limit(filter.limit + 1);
}

export async function findEmergencyCallRow(db: DbExecutor, emergencyCallId: string) {
  const [row] = await db
    .select({ ...listColumns, payloadEnc: emergencyCalls.payloadEnc })
    .from(emergencyCalls)
    .innerJoin(incidents, eq(incidents.id, emergencyCalls.incidentId))
    .innerJoin(recipients, eq(recipients.id, incidents.recipientId))
    .where(eq(emergencyCalls.id, emergencyCallId))
    .limit(1);
  return row ?? null;
}

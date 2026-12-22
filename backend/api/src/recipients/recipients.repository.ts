import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, asc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

// 대상자·배정이 읽고 쓰는 쿼리 (이슈 #90). 시각은 DB 시각(`now()`)으로 잽니다.

/** `DbExecutor`에 삭제가 더해진 모양(연결과 트랜잭션이 모두 만족) */
export type DbWriter = DbExecutor & Pick<NodePgDatabase<typeof schema>, "delete">;

const { agencies, CLOSED_INCIDENT_STATUSES, guardians, incidents, recipientAssignments, recipients, reportDeliveries, reports, users } = schema;

export type RecipientRow = typeof recipients.$inferSelect;
export type RecipientInsert = typeof recipients.$inferInsert;

export interface ListScope {
  role: "ADMIN" | "CARE_WORKER" | "SOCIAL_WORKER";
  userId: string;
}

const LIST_COLUMNS = {
  id: recipients.id,
  recipientCode: recipients.recipientCode,
  name: recipients.name,
  status: recipients.status,
  addressRegion: recipients.addressRegion,
  careGroup: recipients.careGroup,
  agencyId: recipients.agencyId,
  serviceStartDate: recipients.serviceStartDate,
  addressCheckRequiredAt: recipients.addressCheckRequiredAt,
} as const;

/**
 * 대상자 목록(대상자 번호 순). 담당자는 자기가 배정된 대상자만, 관리자는 전체입니다.
 * 응답에 필요한 칸만 고르므로 상세 주소·전화번호·비상연락망·건강정보는 읽지도 않습니다.
 * `limit + 1`개를 읽어 다음 쪽이 있는지 알립니다.
 */
export async function listRecipients(
  db: DbExecutor,
  options: { scope: ListScope; status?: RecipientRow["status"]; afterCode?: string; limit: number },
) {
  const { scope, status, afterCode, limit } = options;
  return db
    .select(LIST_COLUMNS)
    .from(recipients)
    .where(
      and(
        isNull(recipients.deletedAt),
        status ? eq(recipients.status, status) : undefined,
        afterCode ? gt(recipients.recipientCode, afterCode) : undefined,
        scope.role === "ADMIN"
          ? undefined
          : sql`exists (select 1 from ${recipientAssignments} ra where ra.recipient_id = ${recipients.id} and ra.user_id = ${scope.userId})`,
      ),
    )
    .orderBy(asc(recipients.recipientCode))
    .limit(limit + 1);
}

/**
 * 서버 없이 보는 목록(`view=offline-cache`, 이슈 #123). 이 담당자가 1·2차(`alert_priority`가 있는)로 배정된 대상자만, 대상자 번호 순입니다.
 * 번호·이름·전화번호 칸만 읽고 주소·건강정보는 읽지 않습니다.
 */
export async function listOfflineCacheRecipients(db: DbExecutor, options: { userId: string; afterCode?: string; limit: number }) {
  const { userId, afterCode, limit } = options;
  return db
    .select({ id: recipients.id, recipientCode: recipients.recipientCode, name: recipients.name, phoneEnc: recipients.phoneEnc })
    .from(recipients)
    .innerJoin(recipientAssignments, and(eq(recipientAssignments.recipientId, recipients.id), eq(recipientAssignments.userId, userId), sql`${recipientAssignments.alertPriority} is not null`))
    .where(and(isNull(recipients.deletedAt), afterCode ? gt(recipients.recipientCode, afterCode) : undefined))
    .orderBy(asc(recipients.recipientCode))
    .limit(limit + 1);
}

/** 삭제되지 않은 대상자 한 명. `forUpdate`면 행을 잠가 배정·상태 변경이 한 줄로 이어지게 합니다. */
export async function findRecipient(db: DbExecutor, recipientId: string, options: { forUpdate?: boolean } = {}): Promise<RecipientRow | null> {
  const query = db
    .select()
    .from(recipients)
    .where(and(eq(recipients.id, recipientId), isNull(recipients.deletedAt)))
    .limit(1);
  const [row] = await (options.forUpdate ? query.for("update") : query);
  return row ?? null;
}

export async function insertRecipient(db: DbExecutor, values: RecipientInsert): Promise<RecipientRow> {
  const [row] = await db.insert(recipients).values(values).returning();
  return row as RecipientRow;
}

/**
 * 대상자를 고칩니다. `requireNoActiveIncident`가 참이면 진행 중인 사건이 없을 때만 고칩니다(운영 종료).
 * 조건이 맞지 않아 바뀐 행이 0이면 `null`입니다.
 */
export async function updateRecipient(
  db: DbExecutor,
  recipientId: string,
  set: Partial<RecipientInsert>,
  options: { requireNoActiveIncident?: boolean } = {},
): Promise<RecipientRow | null> {
  const closed = sql.join(
    CLOSED_INCIDENT_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );
  const [row] = await db
    .update(recipients)
    .set(set)
    .where(
      and(
        eq(recipients.id, recipientId),
        isNull(recipients.deletedAt),
        options.requireNoActiveIncident
          ? sql`not exists (select 1 from ${incidents} i where i.recipient_id = ${recipients.id} and i.status not in (${closed}))`
          : undefined,
      ),
    )
    .returning();
  return row ?? null;
}

/** 진행 중인(끝나지 않은) 사건이 있는지. */
export async function hasActiveIncident(db: DbExecutor, recipientId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: incidents.id })
    .from(incidents)
    .where(and(eq(incidents.recipientId, recipientId), sql`${incidents.status} not in (${sql.join(CLOSED_INCIDENT_STATUSES.map((s) => sql`${s}`), sql`, `)})`))
    .limit(1);
  return row !== undefined;
}

export async function agencyExists(db: DbExecutor, agencyId: string): Promise<boolean> {
  const [row] = await db.select({ id: agencies.id }).from(agencies).where(eq(agencies.id, agencyId)).limit(1);
  return row !== undefined;
}

export interface AssignmentRow {
  userId: string;
  name: string;
  role: (typeof users.$inferSelect)["role"];
  alertPriority: number | null;
}

/** 배정 목록. 1차, 2차, 순서 없는 배정 순이고 같으면 이름 순입니다. */
export async function listAssignmentRows(db: DbExecutor, recipientId: string): Promise<AssignmentRow[]> {
  return db
    .select({ userId: recipientAssignments.userId, name: users.name, role: users.role, alertPriority: recipientAssignments.alertPriority })
    .from(recipientAssignments)
    .innerJoin(users, eq(users.id, recipientAssignments.userId))
    .where(eq(recipientAssignments.recipientId, recipientId))
    .orderBy(sql`${recipientAssignments.alertPriority} asc nulls last`, asc(users.name), asc(users.id));
}

export interface AssignableStaffRow {
  userId: string;
  name: string;
  role: "CARE_WORKER" | "SOCIAL_WORKER";
}

/**
 * 배정 후보(F-RCP-03 1번, 부록 B 356번): 그 기관의 `ACTIVE` 생활지원사·사회복지사. 이름 순이고 커서 없이 전체입니다.
 * 응답 허용 목록에 맞춰 아이디·이름·역할만 읽습니다(전화번호·이메일은 읽지도 않음).
 */
export async function listAssignableStaff(db: DbExecutor, agencyId: string): Promise<AssignableStaffRow[]> {
  const rows = await db
    .select({ userId: users.id, name: users.name, role: users.role })
    .from(users)
    .where(
      and(
        eq(users.agencyId, agencyId),
        eq(users.status, "ACTIVE"),
        isNull(users.deletedAt),
        inArray(users.role, ["CARE_WORKER", "SOCIAL_WORKER"]),
      ),
    )
    .orderBy(asc(users.name), asc(users.id));
  return rows.map((row) => ({ ...row, role: row.role === "SOCIAL_WORKER" ? "SOCIAL_WORKER" : "CARE_WORKER" }));
}

export interface UserCandidate {
  id: string;
  role: (typeof users.$inferSelect)["role"];
  status: (typeof users.$inferSelect)["status"];
  agencyId: string | null;
  deletedAt: Date | null;
}

/**
 * 배정할 계정의 현재 상태. `forShare`면 행을 공유 잠금으로 읽어, 이 트랜잭션이 끝날 때까지 계정 정지(`PATCH /users/{userId}`)가 끼어들지 못하게 합니다(#1143).
 * 공유 잠금끼리는 서로 막지 않습니다. 정지가 먼저 잠갔으면 끝나기를 기다렸다가 바뀐 상태를 읽습니다.
 */
export async function findUsersByIds(db: DbExecutor, userIds: readonly string[], options: { forShare?: boolean } = {}): Promise<UserCandidate[]> {
  if (userIds.length === 0) {
    return [];
  }
  const query = db
    .select({ id: users.id, role: users.role, status: users.status, agencyId: users.agencyId, deletedAt: users.deletedAt })
    .from(users)
    .where(inArray(users.id, [...userIds]));
  return options.forShare ? query.for("share") : query;
}

/**
 * 배정 전체 교체. 이 대상자의 배정을 모두 지우고 새로 넣습니다.
 * 1·2차 유일 색인 때문에 사람끼리 순서를 맞바꿀 때도 한 줄씩 고치지 않고 통째로 바꿉니다(트랜잭션 안에서 부릅니다).
 */
export async function replaceAssignmentRows(
  db: DbWriter,
  recipientId: string,
  rows: ReadonlyArray<{ userId: string; alertPriority: 1 | 2 | null }>,
): Promise<void> {
  await db.delete(recipientAssignments).where(eq(recipientAssignments.recipientId, recipientId));
  if (rows.length > 0) {
    await db.insert(recipientAssignments).values(rows.map((row) => ({ recipientId, userId: row.userId, alertPriority: row.alertPriority })));
  }
}

export interface GuardianRecipientRow {
  id: string;
  recipientCode: string;
  name: string;
  phoneEnc: string | null;
  isGuardianAlertEnabled: boolean;
  agencyName: string;
  agencyPhone: string;
}

/**
 * 보호자에게 연결된 대상자(대상자 번호 순). 연결이 살아 있고(`unlinked_at IS NULL`) 운영 중(`ACTIVE`)이며 지워지지 않은 대상자만입니다.
 * #119가 연결 확인 함수를 만들면 이 조회를 그 함수로 바꿉니다. 응답에 필요한 칸만 읽습니다(주소·생년월일·비상연락망·건강정보는 읽지 않음).
 * `limit + 1`개를 읽어 다음 쪽이 있는지 알립니다.
 */
export async function listGuardianRecipients(
  db: DbExecutor,
  options: { guardianUserId: string; afterCode?: string; recipientId?: string; limit: number },
): Promise<GuardianRecipientRow[]> {
  const { guardianUserId, afterCode, recipientId, limit } = options;
  return db
    .select({
      id: recipients.id,
      recipientCode: recipients.recipientCode,
      name: recipients.name,
      phoneEnc: recipients.phoneEnc,
      isGuardianAlertEnabled: recipients.isGuardianAlertEnabled,
      agencyName: agencies.name,
      agencyPhone: agencies.phone,
    })
    .from(guardians)
    .innerJoin(recipients, eq(recipients.id, guardians.recipientId))
    .innerJoin(agencies, eq(agencies.id, recipients.agencyId))
    .where(
      and(
        eq(guardians.userId, guardianUserId),
        isNull(guardians.unlinkedAt),
        isNull(recipients.deletedAt),
        eq(recipients.status, "ACTIVE"),
        recipientId ? eq(recipients.id, recipientId) : undefined,
        afterCode ? gt(recipients.recipientCode, afterCode) : undefined,
      ),
    )
    .orderBy(asc(recipients.recipientCode))
    .limit(limit + 1);
}

/** 이 보호자에게 전달된(`DELIVERED`) 보호자용 보고서 가운데 대상자별 가장 최근 전달 시각. */
export async function loadLastGuardianReportDelivered(
  db: DbExecutor,
  guardianUserId: string,
  recipientIds: readonly string[],
): Promise<Map<string, Date>> {
  if (recipientIds.length === 0) {
    return new Map();
  }
  const rows = await db
    .select({ recipientId: reports.recipientId, deliveredAt: sql<Date | string>`max(${reportDeliveries.deliveredAt})` })
    .from(reportDeliveries)
    .innerJoin(reports, eq(reports.id, reportDeliveries.reportId))
    .where(
      and(
        eq(reportDeliveries.audience, "GUARDIAN"),
        eq(reportDeliveries.guardianUserId, guardianUserId),
        eq(reportDeliveries.status, "DELIVERED"),
        inArray(reports.recipientId, [...recipientIds]),
      ),
    )
    .groupBy(reports.recipientId);
  return new Map(rows.flatMap((row) => (row.deliveredAt === null ? [] : [[row.recipientId, new Date(row.deliveredAt)] as const])));
}

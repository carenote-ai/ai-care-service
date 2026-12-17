import { eq } from "drizzle-orm";
import { guardians, recipientAssignments, users } from "../db/schema/index.js";
import type { DbExecutor, OutboxDatabase } from "../queue/outbox.js";

/**
 * 메모와 PDF 본문에 나올 수 있는 등록된 이름(명세 04 F-RPT-02 3번). 이 대상자에게 배정된 담당자와 보호자(연결이 끊긴 사람 포함)입니다.
 * 암호화된 비상연락망(`emergency_contacts_enc`)의 이름은 정기 워커에 복호화 권한이 없어 찾지 못합니다.
 */
export async function loadRelatedNames(db: OutboxDatabase | DbExecutor, recipientId: string): Promise<{ staffNames: string[]; guardianNames: string[] }> {
  const staff = await db
    .select({ name: users.name })
    .from(recipientAssignments)
    .innerJoin(users, eq(users.id, recipientAssignments.userId))
    .where(eq(recipientAssignments.recipientId, recipientId))
    .orderBy(users.id);
  const family = await db.select({ name: users.name }).from(guardians).innerJoin(users, eq(users.id, guardians.userId)).where(eq(guardians.recipientId, recipientId)).orderBy(users.id);
  return { staffNames: staff.map((row) => row.name), guardianNames: family.map((row) => row.name) };
}

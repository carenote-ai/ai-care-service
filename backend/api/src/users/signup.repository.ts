import type { StaffRole } from "@ai-care/contracts";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, eq, isNull, sql } from "drizzle-orm";

// 가입 신청·승인·반려·재신청이 읽고 쓰는 쿼리 (이슈 #86). 시각은 DB 시각(`now()`)으로 잽니다.
// 상태는 조건부 업데이트(지금 상태)로만 바꿉니다. 바뀐 행이 없으면 `null`을 돌려주고, 부르는 쪽이 409로 답합니다.

const { agencies, users } = schema;

type UserRow = typeof users.$inferSelect;

/** 가입 신청 행. 비밀번호는 해시, 전화번호는 암호문으로 받습니다. */
export interface NewApplication {
  loginId: string;
  passwordHash: string;
  name: string;
  phoneEnc: string;
  role: StaffRole;
  agencyId: string;
  termsVersion: string;
}

export async function agencyExists(db: DbExecutor, agencyId: string): Promise<boolean> {
  const [row] = await db.select({ id: agencies.id }).from(agencies).where(eq(agencies.id, agencyId)).limit(1);
  return row !== undefined;
}

/** `PENDING` 계정을 만듭니다. 약관 동의 시각은 DB 시각입니다. 로그인 ID가 겹치면 DB의 유일 제약(`users_login_id_key`)이 던집니다. */
export async function insertApplication(db: DbExecutor, input: NewApplication): Promise<{ id: string }> {
  const [row] = await db
    .insert(users)
    .values({ ...input, status: "PENDING", termsAgreedAt: sql`now()` })
    .returning({ id: users.id });
  if (!row) {
    throw new Error("가입 신청 행을 만들지 못했습니다");
  }
  return row;
}

/** 로그인 ID 유일 제약 위반인지. Drizzle이 감싼 오류(`cause`)도 봅니다. */
export function isLoginIdTaken(error: unknown): boolean {
  const e = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
  const code = e.code ?? e.cause?.code;
  const constraint = e.constraint ?? e.cause?.constraint;
  return code === "23505" && constraint === "users_login_id_key";
}

export interface ApplicantRow {
  id: string;
  role: UserRow["role"];
  status: UserRow["status"];
  agencyId: string | null;
}

/** 승인·반려할 계정을 잠그고 읽습니다(`FOR UPDATE`). 같은 신청을 동시에 처리하면 한 요청만 이깁니다. 삭제된 계정은 없는 것으로 봅니다. */
export async function lockApplicant(tx: DbExecutor, userId: string): Promise<ApplicantRow | null> {
  const [row] = await tx
    .select({ id: users.id, role: users.role, status: users.status, agencyId: users.agencyId })
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .for("update")
    .limit(1);
  return row ?? null;
}

export async function findAdminAgencyId(db: DbExecutor, adminUserId: string): Promise<string | null> {
  const [row] = await db.select({ agencyId: users.agencyId }).from(users).where(eq(users.id, adminUserId)).limit(1);
  return row?.agencyId ?? null;
}

/** `PENDING` → `ACTIVE`. 역할을 확정하고 승인한 관리자와 시각을 남깁니다. */
export async function approveApplicant(
  tx: DbExecutor,
  input: { userId: string; role: StaffRole; adminUserId: string },
): Promise<{ role: UserRow["role"]; approvedAt: Date } | null> {
  const [row] = await tx
    .update(users)
    .set({ status: "ACTIVE", role: input.role, approvedBy: input.adminUserId, approvedAt: sql`now()`, rejectedReason: null })
    .where(and(eq(users.id, input.userId), eq(users.status, "PENDING"), isNull(users.deletedAt)))
    .returning({ role: users.role, approvedAt: users.approvedAt });
  return row?.approvedAt ? { role: row.role, approvedAt: row.approvedAt } : null;
}

/** `PENDING` → `REJECTED`. 사유를 남깁니다. */
export async function rejectApplicant(tx: DbExecutor, input: { userId: string; reason: string }): Promise<{ role: UserRow["role"] } | null> {
  const [row] = await tx
    .update(users)
    .set({ status: "REJECTED", rejectedReason: input.reason, approvedBy: null, approvedAt: null })
    .where(and(eq(users.id, input.userId), eq(users.status, "PENDING"), isNull(users.deletedAt)))
    .returning({ role: users.role });
  return row ?? null;
}

/** 다시 신청할 값. 전화번호는 암호문입니다. */
export interface Reapplication {
  name: string;
  phoneEnc: string;
  role: StaffRole;
  agencyId: string;
  termsVersion: string;
}

/**
 * `REJECTED` → `PENDING`. 고친 신청 값과 새 동의 시각을 넣고 반려 사유를 지웁니다.
 * 신청 시각(`appliedAt`)은 동의 시각이므로 승인 대기 목록에 다시 신청한 시각으로 보입니다.
 */
export async function reapply(tx: DbExecutor, userId: string, input: Reapplication): Promise<{ id: string } | null> {
  const [row] = await tx
    .update(users)
    .set({ ...input, status: "PENDING", rejectedReason: null, termsAgreedAt: sql`now()` })
    .where(and(eq(users.id, userId), eq(users.status, "REJECTED"), isNull(users.deletedAt)))
    .returning({ id: users.id });
  return row ?? null;
}

export async function findStatus(db: DbExecutor, userId: string): Promise<UserRow["status"] | null> {
  const [row] = await db.select({ status: users.status }).from(users).where(eq(users.id, userId)).limit(1);
  return row?.status ?? null;
}

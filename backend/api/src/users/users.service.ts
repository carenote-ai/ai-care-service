import type { Me, UserListItem, UserListQuery } from "@ai-care/contracts";
import { appErrorOf, decodeCursor, encodeCursor, type FieldCipher } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { findMe, hasAlertAssignment } from "../auth/auth.repository.js";

const { users } = schema;

const UserCursor = z.object({ name: z.string(), id: z.string() });

/**
 * `GET /users` (관리자, 명세 06장 2-1, F-RCP-03 1번). 배정 화면이 `status=ACTIVE`로 담당자 후보를 고릅니다.
 * 관리자 계정에 소속 기관이 있으면 같은 기관의 계정만, 없으면 전체입니다(P0는 기관 1곳, F-RCP-01).
 * 가입 승인 화면(`AD-020`, #86)은 `status=PENDING`으로 승인 대기 목록을 받습니다.
 * 삭제된 계정은 빼고, 응답에는 로그인 ID·이메일을 싣지 않습니다(허용 목록). 이름 순, 같으면 ID 순입니다.
 * 전화번호는 `AD-021`이 보여 주도록 담당자·보호자 계정에만 복호화해 싣습니다(명세 01장 3, #163). `cipher`가 없으면 `null`입니다.
 * 임시 비밀번호 상태(`mustChangePassword`)도 같이 싣습니다. 가입 승인 화면의 `status=PENDING` 요청에는 둘 다 싣지 않습니다(그 화면은 쓰지 않음).
 */
export async function listUsers(
  db: DbExecutor,
  adminUserId: string,
  query: UserListQuery,
  cipher?: FieldCipher,
): Promise<{ items: UserListItem[]; nextCursor: string | null }> {
  const [admin] = await db.select({ agencyId: users.agencyId }).from(users).where(eq(users.id, adminUserId)).limit(1);
  const after = query.cursor ? decodeCursor(query.cursor, UserCursor) : undefined;
  const rows = await db
    .select({ id: users.id, name: users.name, role: users.role, status: users.status, agencyId: users.agencyId, termsAgreedAt: users.termsAgreedAt, phoneEnc: users.phoneEnc, mustChangePassword: users.mustChangePassword })
    .from(users)
    .where(
      and(
        isNull(users.deletedAt),
        query.status ? eq(users.status, query.status) : undefined,
        query.role ? eq(users.role, query.role) : undefined,
        admin?.agencyId ? eq(users.agencyId, admin.agencyId) : undefined,
        after ? sql`(${users.name}, ${users.id}) > (${after.name}, ${after.id})` : undefined,
      ),
    )
    .orderBy(asc(users.name), asc(users.id))
    .limit(query.limit + 1);
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  // 신청 시각(`appliedAt`, #86)은 약관 동의 시각입니다. 가입과 재신청이 그때의 DB 시각으로 다시 씁니다.
  const showPhone = cipher !== undefined && query.status !== "PENDING";
  const items = await Promise.all(
    page.map(async ({ termsAgreedAt, phoneEnc, mustChangePassword, ...row }) => ({
      ...row,
      appliedAt: termsAgreedAt.toISOString(),
      ...(showPhone
        ? { phone: row.role === "ADMIN" || !phoneEnc ? null : await cipher.decrypt("phone", phoneEnc), mustChangePassword }
        : {}),
    })),
  );
  return { items, nextCursor: rows.length > query.limit && last ? encodeCursor({ name: last.name, id: last.id }) : null };
}

/**
 * 1·2차로 배정된 계정은 정지할 수 없습니다(F-RCP-03, 409 `USER_HAS_ALERT_ASSIGNMENT`). 정지 API(#163)가 정지 전에 부릅니다.
 * 배정을 먼저 바꿔야 합니다. 삭제된 대상자의 배정은 세지 않습니다.
 */
export async function assertCanSuspend(db: DbExecutor, userId: string): Promise<void> {
  if (await hasAlertAssignment(db, userId)) {
    throw appErrorOf("USER_HAS_ALERT_ASSIGNMENT");
  }
}

// `GET /users/me` (명세 02 F-AUTH-05, 06장 2-1, 부록 B 268·269번).

/**
 * 내 정보. 응답 필드는 허용 목록으로 고릅니다(전화번호·로그인 ID·비밀번호 해시는 읽지도 않음).
 * `status`·`role`·`mustChangePassword`는 DB의 현재 값입니다.
 */
export async function getMe(db: DbExecutor, userId: string): Promise<Me> {
  const row = await findMe(db, userId);
  if (!row) {
    throw appErrorOf("AUTH_TOKEN_INVALID");
  }
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    status: row.status,
    agencyName: row.agencyName,
    hasAlertAssignment: await hasAlertAssignment(db, userId),
    mustChangePassword: row.mustChangePassword,
    // 반려 사유는 `REJECTED`일 때만 보여 줍니다(`CM-030`, #86).
    rejectedReason: row.status === "REJECTED" ? row.rejectedReason : null,
  };
}

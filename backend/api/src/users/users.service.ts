import type { Me } from "@ai-care/contracts";
import { appErrorOf } from "@ai-care/shared";
import type { DbExecutor } from "@ai-care/shared/queue";
import { findMe, hasAlertAssignment } from "../auth/auth.repository.js";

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
  };
}

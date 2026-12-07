// 사용자 목록 API의 형식 (명세 02 F-RCP-03 1번, 06장 2-1 `GET /users`).
// 담당자 배정 화면이 같은 기관의 `ACTIVE` 계정 가운데 1·2차와 사회복지사를 고를 때 씁니다(`GET /users?status=ACTIVE`).
// 응답은 `{ data: UserListItem[], meta: { nextCursor, traceId } }`입니다(규약 5-3).
//
// 명세에 필드 이름이 없어 이 파일에서 정한 이름(명세 반영 PR 전까지 `[제안]`): `id`, `name`, `role`, `status`, `agencyId`.
// 전화번호·로그인 ID·이메일은 싣지 않습니다(허용 목록). 관리자 사용자 목록(`AD-021`, F-AUTH-02)의 전화번호 열은 그 이슈가 따로 정합니다.
import { z } from "zod";
import { CursorQuery, Uuid } from "../common.js";
import { Role, UserStatus } from "../enums/index.js";

/** `GET /users` 쿼리. 관리자만 부릅니다. 같은 기관의 계정만 돌려줍니다. */
export const UserListQuery = CursorQuery.extend({
  status: UserStatus.optional(),
  role: Role.optional(),
});
export type UserListQuery = z.infer<typeof UserListQuery>;

/** 사용자 목록의 `data[]` 한 항목. */
export const UserListItem = z.looseObject({
  id: Uuid,
  name: z.string(),
  role: Role,
  status: UserStatus,
  /** 소속 기관. 없으면 `null`. */
  agencyId: Uuid.nullable(),
});
export type UserListItem = z.infer<typeof UserListItem>;

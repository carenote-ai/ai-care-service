// 보호자 초대 코드와 연결 API의 형식 (명세 02 F-RCP-04·F-AUTH-03, 05장 `AD-042` 보호자 탭·`CM-021`, 06장 2-2, 07장 4-2, 이슈 #119).
// 응답 스키마는 `{ data, meta }`의 `data` 부분입니다(규약 5-3). 목록의 쿼리는 공통 `CursorQuery`입니다.
//
// - `POST /recipients/{recipientId}/guardian-invites` (관리자, 본문 없음): 초대 코드 발급. 201 `GuardianInviteCreateResponse`.
// - `GET /recipients/{recipientId}/guardian-invites` (관리자): 초대 코드 목록 `GuardianInviteListItem[]`, 만든 시각 최신순.
// - `DELETE /guardian-invites/{inviteId}` (관리자): 초대 코드 취소. 204. 이미 쓴 코드는 409 `REGISTRATION_CODE_USED`.
// - `GET /recipients/{recipientId}/guardians` (관리자): 연결 중인 보호자 `RecipientGuardian[]`, 연결 시각 최신순.
// - `DELETE /guardians/{guardianId}` (관리자): 보호자 연결 해제. 204.
// - 보호자 가입은 `POST /users`(`users/index.ts`의 `GuardianSignupRequest`)입니다.
//
// 명세에 없어 이 파일에서 정한 것(부록 B 340번 `[제안]`): 필드 이름, 코드의 글자와 길이, 목록의 상태 이름.
// 초대 코드 원문은 발급 응답에 한 번만 싣습니다. 서버는 해시만 저장하고, 목록·로그·감사 로그에는 코드도 해시도 싣지 않습니다.
// 보호자의 전화번호는 사용자 목록(`AD-021`)에서만 보므로(01장 3) 이 응답에는 없습니다.
// 넣지 않은 것: 로그인한 보호자의 추가 연결 `POST /guardians`(`GD-040`, `P1`).
import { z } from "zod";
import { DateTime, Uuid } from "../common.js";

/** 초대 코드에 쓰는 글자. 손으로 옮겨 적을 수 있게 헷갈리는 글자(0·O, 1·I·L, U)를 뺐습니다. */
export const GUARDIAN_INVITE_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";
/** 초대 코드 글자 수(`-` 빼고). 30가지 글자 12개는 약 59비트입니다. */
export const GUARDIAN_INVITE_CODE_LENGTH = 12;

/** 사람이 넣은 코드를 저장·비교하는 모양으로 바꿉니다: 빈칸과 `-`를 지우고 대문자로. */
export function normalizeGuardianInviteCode(input: string): string {
  return input.replace(/[\s-]/g, "").toUpperCase();
}

/** 화면에 보이는 모양 `ABCD-EFGH-JKMN`. */
export function formatGuardianInviteCode(code: string): string {
  return normalizeGuardianInviteCode(code).replace(/(.{4})(?=.)/g, "$1-");
}

/** 요청으로 받는 초대 코드. 소문자, 빈칸, `-`가 섞여도 받고 정리한 12자를 돌려줍니다. 글자나 길이가 다르면 400입니다. */
export const GuardianInviteCode = z
  .string()
  .max(64)
  .overwrite(normalizeGuardianInviteCode)
  .regex(new RegExp(`^[${GUARDIAN_INVITE_CODE_ALPHABET}]{${GUARDIAN_INVITE_CODE_LENGTH}}$`))
  .describe("빈칸과 `-`를 지우고 대문자로 바꾼 뒤 pattern과 견줍니다.");

/** 대상자와의 관계(예: "자녀"). `guardians.relationship`. 길이 상한은 비상연락망의 관계와 같습니다. */
export const GuardianRelationship = z.string().trim().min(1).max(50);

/**
 * 발급 응답 `201`의 `data`. `code`(원문, `ABCD-EFGH-JKMN`)는 이 응답에만 있습니다. 관리자가 보호자에게 직접 전달합니다.
 * `expiresAt`은 DB 시각 기준 `auth.guardian_invite_ttl_hour`(72시간) 뒤입니다.
 */
export const GuardianInviteCreateResponse = z.looseObject({
  inviteId: Uuid,
  code: z.string().min(1),
  expiresAt: DateTime,
});
export type GuardianInviteCreateResponse = z.infer<typeof GuardianInviteCreateResponse>;

/** 대기(`PENDING`, 쓸 수 있음)·사용됨·취소됨·만료. 여럿에 해당하면 사용됨, 취소됨, 만료 순서로 봅니다. */
export const GuardianInviteStatus = z.enum(["PENDING", "USED", "CANCELLED", "EXPIRED"]);
export type GuardianInviteStatus = z.infer<typeof GuardianInviteStatus>;

/** 초대 코드 목록의 한 줄. 코드 원문은 저장하지 않아 다시 볼 수 없습니다. */
export const GuardianInviteListItem = z.looseObject({
  id: Uuid,
  status: GuardianInviteStatus,
  createdAt: DateTime,
  expiresAt: DateTime,
  usedAt: DateTime.nullable(),
  cancelledAt: DateTime.nullable(),
});
export type GuardianInviteListItem = z.infer<typeof GuardianInviteListItem>;

/** 연결 중인 보호자 목록의 한 줄. `id`는 연결(`guardians`)의 ID이고 연결 해제에 씁니다. */
export const RecipientGuardian = z.looseObject({
  id: Uuid,
  userId: Uuid,
  name: z.string(),
  relationship: z.string(),
  linkedAt: DateTime,
});
export type RecipientGuardian = z.infer<typeof RecipientGuardian>;

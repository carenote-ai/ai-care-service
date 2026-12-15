// 보호자 초대 코드·연결 호출(`AD-042` 보호자 탭, 이슈 #119). 공유 알림 켜기·끄기는 `recipients.ts`의 `updateRecipient`입니다.
import { GuardianInviteCreateResponse, GuardianInviteListItem, RecipientGuardian } from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

export interface GuardianPage<T> {
  items: T[];
  nextCursor: string | null;
}

export const GUARDIAN_PAGE_SIZE = 20;

export interface GuardiansApi {
  /** `GET /recipients/{recipientId}/guardians` — 연결 중인 보호자 */
  listRecipientGuardians(recipientId: string, cursor?: string | null): Promise<GuardianPage<RecipientGuardian>>;
  /** `DELETE /guardians/{guardianId}` — 연결 해제 */
  unlinkGuardian(guardianId: string): Promise<void>;
  /** `GET /recipients/{recipientId}/guardian-invites` — 코드 원문 없이 상태와 시각만 */
  listGuardianInvites(recipientId: string, cursor?: string | null): Promise<GuardianPage<GuardianInviteListItem>>;
  /** `POST /recipients/{recipientId}/guardian-invites` — 코드 원문은 이 응답에만 있습니다. */
  createGuardianInvite(recipientId: string): Promise<GuardianInviteCreateResponse>;
  /** `DELETE /guardian-invites/{inviteId}` — 이미 쓴 코드는 409 `REGISTRATION_CODE_USED` */
  cancelGuardianInvite(inviteId: string): Promise<void>;
}

export function createGuardiansApi({ authed }: ApiHttp): GuardiansApi {
  const ofRecipient = (recipientId: string, name: string) => `/recipients/${encodeURIComponent(recipientId)}/${name}`;

  async function page(path: string, cursor: string | null | undefined) {
    const query = new URLSearchParams({ limit: String(GUARDIAN_PAGE_SIZE) });
    if (cursor) query.set("cursor", cursor);
    const result = await authed.requestPage<unknown>("GET", `${path}?${query.toString()}`);
    return { data: result.data, nextCursor: result.meta.nextCursor ?? null };
  }

  return {
    async listRecipientGuardians(recipientId, cursor) {
      const { data, nextCursor } = await page(ofRecipient(recipientId, "guardians"), cursor);
      return { items: parsed(RecipientGuardian.array(), data), nextCursor };
    },
    async unlinkGuardian(guardianId) {
      await authed.request<null>("DELETE", `/guardians/${encodeURIComponent(guardianId)}`);
    },
    async listGuardianInvites(recipientId, cursor) {
      const { data, nextCursor } = await page(ofRecipient(recipientId, "guardian-invites"), cursor);
      return { items: parsed(GuardianInviteListItem.array(), data), nextCursor };
    },
    async createGuardianInvite(recipientId) {
      return parsed(GuardianInviteCreateResponse, await authed.request<unknown>("POST", ofRecipient(recipientId, "guardian-invites")));
    },
    async cancelGuardianInvite(inviteId) {
      await authed.request<null>("DELETE", `/guardian-invites/${encodeURIComponent(inviteId)}`);
    },
  };
}

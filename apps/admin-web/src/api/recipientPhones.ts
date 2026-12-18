// 대상자 폰(`AD-042` 대상자 폰 탭, 명세 02 F-AUTH-11, 이슈 #169) 호출. 경로·본문은 `@ai-care/contracts`(recipient-devices)를 따릅니다.
import {
  RecipientDeviceListItem,
  RecipientDeviceRevocationResponse,
  RecipientRegistrationCodeCreateResponse,
} from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

/** 한 번에 받는 개수. 규약 5-1의 최대값(100)입니다. 대상자 한 명의 폰은 몇 대뿐이라 쪽을 나누지 않고 끝까지 따라갑니다. */
const PAGE_SIZE = 100;

export interface RecipientPhonesApi {
  /** `POST /recipients/{recipientId}/recipient-registration-codes` (관리자). 등록 코드 원문은 이 응답에만 있습니다. */
  issueRecipientRegistrationCode(recipientId: string): Promise<RecipientRegistrationCodeCreateResponse>;
  /** `GET /recipients/{recipientId}/recipient-devices` (관리자). 커서를 끝까지 따라가 끊긴 폰까지 모두 받습니다. */
  listRecipientPhones(recipientId: string): Promise<RecipientDeviceListItem[]>;
  /** `POST /recipient-devices/{recipientDeviceId}/revocation` (관리자). 그 폰 토큰은 바로 거부됩니다. */
  revokeRecipientPhone(recipientDeviceId: string): Promise<RecipientDeviceRevocationResponse>;
}

export function createRecipientPhonesApi({ authed }: ApiHttp): RecipientPhonesApi {
  return {
    async issueRecipientRegistrationCode(recipientId) {
      const data = await authed.request<unknown>("POST", `/recipients/${encodeURIComponent(recipientId)}/recipient-registration-codes`, { body: {} });
      return parsed(RecipientRegistrationCodeCreateResponse, data);
    },
    async listRecipientPhones(recipientId) {
      const items: RecipientDeviceListItem[] = [];
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
        if (cursor) query.set("cursor", cursor);
        const page = await authed.requestPage<unknown>("GET", `/recipients/${encodeURIComponent(recipientId)}/recipient-devices?${query.toString()}`);
        items.push(...parsed(RecipientDeviceListItem.array(), page.data));
        cursor = page.meta.nextCursor ?? null;
      } while (cursor);
      return items;
    },
    async revokeRecipientPhone(recipientDeviceId) {
      const data = await authed.request<unknown>("POST", `/recipient-devices/${encodeURIComponent(recipientDeviceId)}/revocation`);
      return parsed(RecipientDeviceRevocationResponse, data);
    },
  };
}

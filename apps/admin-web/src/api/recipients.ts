// 대상자 호출. 경로·본문은 명세 06장과 `@ai-care/contracts`를 따릅니다.
import { RecipientListItem } from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

/** 대상자 목록 한 쪽 */
export interface RecipientPage {
  items: RecipientListItem[];
  nextCursor: string | null;
}

/** 목록 한 쪽의 개수. 규약 5-1의 기본값(20)입니다. */
export const RECIPIENT_PAGE_SIZE = 20;

export interface RecipientsApi {
  /** `GET /recipients` (관리자는 전체). 커서 방식입니다. */
  listRecipients(cursor?: string | null): Promise<RecipientPage>;
}

export function createRecipientsApi({ authed }: ApiHttp): RecipientsApi {
  return {
    async listRecipients(cursor) {
      const query = new URLSearchParams({ limit: String(RECIPIENT_PAGE_SIZE) });
      if (cursor) query.set("cursor", cursor);
      const page = await authed.requestPage<unknown>("GET", `/recipients?${query.toString()}`);
      return { items: parsed(RecipientListItem.array(), page.data), nextCursor: page.meta.nextCursor ?? null };
    },
  };
}

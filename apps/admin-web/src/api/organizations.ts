// 기관(`AD-030`, 이슈 #173) 호출. 경로·본문은 명세 02 F-RCP-01과 `@ai-care/contracts`(agencies)를 따릅니다.
// `api/index.ts`는 고치지 않습니다.
import { AgencyListItem, type AgencyCreateRequest, type AgencyUpdateRequest } from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

/** 한 번에 받는 개수. 규약 5-1의 최대값(100)입니다. */
const PAGE_SIZE = 100;

export interface OrganizationsApi {
  /** `GET /agencies` (관리자 토큰이면 전체 항목). 커서를 끝까지 따라갑니다. */
  listAgencies(): Promise<AgencyListItem[]>;
  /** `POST /agencies` (관리자) */
  createAgency(body: AgencyCreateRequest): Promise<AgencyListItem>;
  /** `PATCH /agencies/{agencyId}` (관리자) */
  updateAgency(agencyId: string, body: AgencyUpdateRequest): Promise<AgencyListItem>;
}

export function createOrganizationsApi({ authed }: ApiHttp): OrganizationsApi {
  return {
    async listAgencies() {
      const items: AgencyListItem[] = [];
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
        if (cursor) query.set("cursor", cursor);
        const page = await authed.requestPage<unknown>("GET", `/agencies?${query.toString()}`);
        items.push(...parsed(AgencyListItem.array(), page.data));
        cursor = page.meta.nextCursor ?? null;
      } while (cursor);
      return items;
    },
    async createAgency(body) {
      return parsed(AgencyListItem, await authed.request<unknown>("POST", "/agencies", { body }));
    },
    async updateAgency(agencyId, body) {
      return parsed(AgencyListItem, await authed.request<unknown>("PATCH", `/agencies/${encodeURIComponent(agencyId)}`, { body }));
    },
  };
}

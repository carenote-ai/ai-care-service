// 대상자 호출. 경로·본문은 명세 06장과 `@ai-care/contracts`를 따릅니다.
// `AD-040`~`AD-042`(이슈 #91)이 쓰는 호출은 모두 이 파일에 둡니다. 배정 후보(`GET /users`)와 기관 목록(`GET /agencies`)도
// 대상자 화면만 쓰는 용도라 여기에 둡니다(`users.ts`는 #88·#163, `organizations.ts`는 #173이 고치는 파일이라 겹치지 않게).
import {
  AgencyListItem,
  RecipientAdminDetail,
  RecipientAssignment,
  RecipientListItem,
  UserListItem,
  type RecipientAssignmentInput,
  type RecipientCreateRequestInput,
  type RecipientUpdateRequest,
} from "@ai-care/contracts";
import { parsed, type ApiHttp } from "./shared.js";

/** 대상자 목록 한 쪽 */
export interface RecipientPage {
  items: RecipientListItem[];
  nextCursor: string | null;
}

/** 목록 한 쪽의 개수. 규약 5-1의 기본값(20)입니다. */
export const RECIPIENT_PAGE_SIZE = 20;

/** 배정 후보·기관처럼 한 번에 다 받아 고르는 목록의 한 쪽 개수. 규약 5-1의 최대값(100)입니다. */
const PICK_PAGE_SIZE = 100;

/** 배정할 수 있는 역할(F-RCP-03 1번: 생활지원사·사회복지사). */
const STAFF_ROLES = new Set(["CARE_WORKER", "SOCIAL_WORKER"]);

export interface RecipientsApi {
  /** `GET /recipients` (관리자는 전체). 커서 방식입니다. 상세 주소는 없습니다. */
  listRecipients(cursor?: string | null): Promise<RecipientPage>;
  /** `GET /recipients/{recipientId}` (관리자). 상세 주소·비상연락망 등을 담고, 서버가 상세 주소 열람을 감사 로그에 남깁니다. */
  getRecipient(recipientId: string): Promise<RecipientAdminDetail>;
  /** `POST /recipients` (관리자). 등록하면 `PREPARING`입니다. */
  createRecipient(body: RecipientCreateRequestInput): Promise<RecipientAdminDetail>;
  /** `PATCH /recipients/{recipientId}` (관리자). 보낸 필드만 바뀝니다. 상태 변경·"주소 확인함"도 이 호출입니다. */
  updateRecipient(recipientId: string, body: RecipientUpdateRequest): Promise<RecipientAdminDetail>;
  /** `GET /recipients/{recipientId}/assignments`. 담당자마다 "수신 가능" 여부를 싣습니다. */
  listRecipientAssignments(recipientId: string): Promise<RecipientAssignment[]>;
  /** `PUT /recipients/{recipientId}/assignments` (관리자). 전체 교체입니다. */
  replaceRecipientAssignments(recipientId: string, assignments: RecipientAssignmentInput[]): Promise<RecipientAssignment[]>;
  /** `GET /users?status=ACTIVE` (관리자, 같은 기관의 계정)에서 생활지원사·사회복지사만. "담당자 추가" 창이 씁니다. */
  listAssignableStaff(): Promise<UserListItem[]>;
  /** `GET /agencies` (관리자 토큰이면 전체 항목). 소속 기관 선택과 목록의 기관 이름에 씁니다. */
  listRecipientAgencies(): Promise<AgencyListItem[]>;
}

export function createRecipientsApi({ authed }: ApiHttp): RecipientsApi {
  /** 커서를 끝까지 따라가 모두 받습니다. 고르는 목록(배정 후보, 기관)에만 씁니다. */
  async function all<T>(path: string, query: URLSearchParams, schema: { safeParse(v: unknown): { success: true; data: T[] } | { success: false } }): Promise<T[]> {
    const items: T[] = [];
    let cursor: string | null = null;
    do {
      const q = new URLSearchParams(query);
      q.set("limit", String(PICK_PAGE_SIZE));
      if (cursor) q.set("cursor", cursor);
      const page = await authed.requestPage<unknown>("GET", `${path}?${q.toString()}`);
      items.push(...parsed(schema, page.data));
      cursor = page.meta.nextCursor ?? null;
    } while (cursor);
    return items;
  }

  const recipientPath = (recipientId: string) => `/recipients/${encodeURIComponent(recipientId)}`;

  return {
    async listRecipients(cursor) {
      const query = new URLSearchParams({ limit: String(RECIPIENT_PAGE_SIZE) });
      if (cursor) query.set("cursor", cursor);
      const page = await authed.requestPage<unknown>("GET", `/recipients?${query.toString()}`);
      return { items: parsed(RecipientListItem.array(), page.data), nextCursor: page.meta.nextCursor ?? null };
    },
    async getRecipient(recipientId) {
      return parsed(RecipientAdminDetail, await authed.request<unknown>("GET", recipientPath(recipientId)));
    },
    async createRecipient(body) {
      return parsed(RecipientAdminDetail, await authed.request<unknown>("POST", "/recipients", { body }));
    },
    async updateRecipient(recipientId, body) {
      return parsed(RecipientAdminDetail, await authed.request<unknown>("PATCH", recipientPath(recipientId), { body }));
    },
    async listRecipientAssignments(recipientId) {
      return parsed(RecipientAssignment.array(), await authed.request<unknown>("GET", `${recipientPath(recipientId)}/assignments`));
    },
    async replaceRecipientAssignments(recipientId, assignments) {
      return parsed(RecipientAssignment.array(), await authed.request<unknown>("PUT", `${recipientPath(recipientId)}/assignments`, { body: { assignments } }));
    },
    async listAssignableStaff() {
      const users = await all("/users", new URLSearchParams({ status: "ACTIVE" }), UserListItem.array());
      return users.filter((user) => STAFF_ROLES.has(user.role));
    },
    async listRecipientAgencies() {
      return all("/agencies", new URLSearchParams(), AgencyListItem.array());
    },
  };
}

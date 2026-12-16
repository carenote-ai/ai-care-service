import type { AgencyCreateRequest, AgencyListItem, AgencyOption, AgencyUpdateRequest, CursorQuery } from "@ai-care/contracts";
import { appErrorOf, decodeCursor, encodeCursor } from "@ai-care/shared";
import type { DbExecutor } from "@ai-care/shared/queue";
import { z } from "zod";
import * as repo from "./agencies.repository.js";

// `GET /agencies` (명세 06장 2-2, 이슈 #86 할 일 6).
// 응답 필드는 허용 목록으로 고릅니다. 인증 없이 부르면(가입 화면 `CM-020`) ID와 이름만, 관리자면 07장 `agencies`의 전체 항목입니다.
// `P0`에서는 시드 기관(#89)이 나옵니다.

const AgencyCursor = z.object({ name: z.string(), id: z.string() });

export type AgencyView = "PUBLIC" | "ADMIN";

const listItemOf = (row: repo.AgencyRow): AgencyListItem => ({ id: row.id, sido: row.sido, sigungu: row.sigungu, name: row.name, reportEmail: row.reportEmail, phone: row.phone });

export async function listAgencies(
  db: DbExecutor,
  view: AgencyView,
  query: CursorQuery,
): Promise<{ items: AgencyOption[] | AgencyListItem[]; nextCursor: string | null }> {
  const after = query.cursor ? decodeCursor(query.cursor, AgencyCursor) : undefined;
  const rows = await repo.listAgencies(db, { after, limit: query.limit + 1 });
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  const nextCursor = rows.length > query.limit && last ? encodeCursor({ name: last.name, id: last.id }) : null;
  const items =
    view === "ADMIN"
      ? page.map(listItemOf)
      : page.map((row): AgencyOption => ({ id: row.id, name: row.name }));
  return { items, nextCursor };
}

/** `POST /agencies` (관리자, 이슈 #173). */
export async function createAgency(db: DbExecutor, body: AgencyCreateRequest): Promise<AgencyListItem> {
  return listItemOf(await repo.insertAgency(db, body));
}

/** `PATCH /agencies/{agencyId}` (관리자, 이슈 #173). 보낸 항목만 바꿉니다. */
export async function updateAgency(db: DbExecutor, agencyId: string, body: AgencyUpdateRequest): Promise<AgencyListItem> {
  const row = await repo.updateAgency(db, agencyId, body);
  if (!row) {
    throw appErrorOf("RESOURCE_NOT_FOUND");
  }
  return listItemOf(row);
}

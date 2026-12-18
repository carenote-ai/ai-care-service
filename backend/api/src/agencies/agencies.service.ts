import { AdminAgencyUpdatedDetail, AgencyChangedField, type AgencyCreateRequest, type AgencyListItem, type AgencyOption, type AgencyUpdateRequest, type CursorQuery } from "@ai-care/contracts";
import { appErrorOf, createAuditLog, decodeCursor, encodeCursor } from "@ai-care/shared";
import { createAuditStore } from "@ai-care/shared/db";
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

/** 수정을 트랜잭션으로 묶을 수 있는 DB (`NodePgDatabase`). */
export interface AgencyTransactional extends DbExecutor {
  transaction<T>(run: (tx: DbExecutor) => Promise<T>): Promise<T>;
}

/**
 * `PATCH /agencies/{agencyId}` (관리자, 이슈 #173). 보낸 항목만 바꿉니다.
 * 값이 실제로 달라졌으면 감사 로그 `ADMIN_AGENCY_UPDATED`를 같은 트랜잭션에 남깁니다(F-OPS-05, #896).
 * `detail`에는 기관 ID와 바뀐 항목 이름만 넣고 값은 넣지 않습니다. 값이 그대로인 요청은 기록하지 않습니다.
 * 승인한 보고서의 전달 주소는 승인 때 고정하므로 이 수정은 그 보고서에 영향이 없습니다(F-RPT-08).
 */
export async function updateAgency(db: AgencyTransactional, actorId: string, agencyId: string, body: AgencyUpdateRequest, traceId: string): Promise<AgencyListItem> {
  return db.transaction(async (tx) => {
    const before = await repo.lockAgency(tx, agencyId);
    if (!before) {
      throw appErrorOf("RESOURCE_NOT_FOUND");
    }
    const changedFields = AgencyChangedField.options.filter((field) => body[field] !== undefined && body[field] !== before[field]);
    if (changedFields.length === 0) {
      return listItemOf(before);
    }
    const row = await repo.updateAgency(tx, agencyId, body);
    if (!row) {
      throw appErrorOf("RESOURCE_NOT_FOUND");
    }
    await createAuditLog({ store: createAuditStore(tx) }).record({
      action: "ADMIN_AGENCY_UPDATED",
      actor: { type: "USER", id: actorId },
      result: "SUCCESS",
      detail: AdminAgencyUpdatedDetail.parse({ agencyId, changedFields }),
      traceId,
    });
    return listItemOf(row);
  });
}

import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { asc, sql } from "drizzle-orm";

// 기관 목록 쿼리 (이슈 #86, 07장 4-2 `agencies`). 이름 순, 같으면 ID 순입니다.

const { agencies } = schema;

export interface AgencyRow {
  id: string;
  sido: string;
  sigungu: string;
  name: string;
  reportEmail: string;
  phone: string;
}

export async function listAgencies(db: DbExecutor, page: { after: { name: string; id: string } | undefined; limit: number }): Promise<AgencyRow[]> {
  return db
    .select({ id: agencies.id, sido: agencies.sido, sigungu: agencies.sigungu, name: agencies.name, reportEmail: agencies.reportEmail, phone: agencies.phone })
    .from(agencies)
    .where(page.after ? sql`(${agencies.name}, ${agencies.id}) > (${page.after.name}, ${page.after.id})` : undefined)
    .orderBy(asc(agencies.name), asc(agencies.id))
    .limit(page.limit);
}

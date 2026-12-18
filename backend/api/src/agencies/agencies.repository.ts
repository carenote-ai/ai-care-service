import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { asc, eq, sql } from "drizzle-orm";

// 기관 쿼리 (이슈 #86·#173, 07장 4-2 `agencies`). 목록은 이름 순, 같으면 ID 순입니다.

const { agencies } = schema;

export interface AgencyRow {
  id: string;
  sido: string;
  sigungu: string;
  name: string;
  reportEmail: string;
  phone: string;
}

export type AgencyValues = Omit<AgencyRow, "id">;

const columns = { id: agencies.id, sido: agencies.sido, sigungu: agencies.sigungu, name: agencies.name, reportEmail: agencies.reportEmail, phone: agencies.phone };

export async function listAgencies(db: DbExecutor, page: { after: { name: string; id: string } | undefined; limit: number }): Promise<AgencyRow[]> {
  return db
    .select(columns)
    .from(agencies)
    .where(page.after ? sql`(${agencies.name}, ${agencies.id}) > (${page.after.name}, ${page.after.id})` : undefined)
    .orderBy(asc(agencies.name), asc(agencies.id))
    .limit(page.limit);
}

export async function insertAgency(db: DbExecutor, values: AgencyValues): Promise<AgencyRow> {
  const [row] = await db.insert(agencies).values(values).returning(columns);
  return row as AgencyRow;
}

/** 고치기 전의 기관을 잠그고 읽습니다. 없는 기관이면 `undefined`. */
export async function lockAgency(db: DbExecutor, agencyId: string): Promise<AgencyRow | undefined> {
  const [row] = await db.select(columns).from(agencies).where(eq(agencies.id, agencyId)).for("update").limit(1);
  return row;
}

/** 없는 기관이면 `undefined`. */
export async function updateAgency(db: DbExecutor, agencyId: string, values: Partial<AgencyValues>): Promise<AgencyRow | undefined> {
  const [row] = await db.update(agencies).set(values).where(eq(agencies.id, agencyId)).returning(columns);
  return row;
}

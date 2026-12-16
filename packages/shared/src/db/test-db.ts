// DB 테스트 도우미. `TEST_DB_URL`(만들 권한이 있는 계정)이 있을 때만 씁니다.
// 실행마다 임시 DB를 새로 만들고 끝나면 지웁니다. 로컬 DB의 데이터는 건드리지 않습니다.
import { randomBytes } from "node:crypto";
import pg from "pg";

export const TEST_DB_URL = process.env.TEST_DB_URL;

export interface TempDatabase {
  pool: pg.Pool;
  drop(): Promise<void>;
}

export async function createTempDatabase(adminUrl: string): Promise<TempDatabase> {
  const name = `ai_care_test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const pool = new pg.Pool({ connectionString: url.toString() });
  // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
  pool.on("error", () => {});
  return {
    pool,
    async drop() {
      await pool.end();
      const c = new pg.Client({ connectionString: adminUrl });
      await c.connect();
      await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await c.end();
    },
  };
}

/** pg 오류 코드. 23505 유일 제약, 23514 검사 제약, 23001 restrict(삭제 막기). */
export async function pgErrorCode(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err) {
    const e = err as { code?: string; cause?: { code?: string } };
    return e.code ?? e.cause?.code;
  }
}

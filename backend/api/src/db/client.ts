import { schema } from "@ai-care/shared/db";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

export interface Database {
  /** Drizzle 클라이언트. 표 정의는 `@ai-care/shared/db`의 `schema`(명세 7장)입니다. */
  db: ReturnType<typeof drizzle<typeof schema>>;
  /** DB에 닿는지 확인합니다. 닿지 않으면 예외를 던집니다. `/ready`가 씁니다. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** `max`는 풀의 최대 연결 수입니다(API는 `DB_POOL_MAX`). 정하지 않으면 `pg` 기본값 10입니다. */
export function createDatabase(url: string, options: { max?: number } = {}): Database {
  const pool = new pg.Pool({ connectionString: url, ...options });
  // 연결이 끊겨도 프로세스가 죽지 않게 합니다. 끊김은 `/ready`가 알립니다.
  pool.on("error", () => undefined);
  return {
    db: drizzle(pool, { schema }),
    async ping() {
      await pool.query("select 1");
    },
    close: () => pool.end(),
  };
}

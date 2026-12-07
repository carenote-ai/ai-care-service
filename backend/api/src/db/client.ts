import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";

export interface Database {
  /** Drizzle 클라이언트. 표 정의와 쿼리는 #79부터 씁니다. */
  db: ReturnType<typeof drizzle>;
  /** DB에 닿는지 확인합니다. 닿지 않으면 예외를 던집니다. `/ready`가 씁니다. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

export function createDatabase(url: string): Database {
  const pool = new pg.Pool({ connectionString: url });
  // 연결이 끊겨도 프로세스가 죽지 않게 합니다. 끊김은 `/ready`가 알립니다.
  pool.on("error", () => undefined);
  return {
    db: drizzle(pool),
    async ping() {
      await pool.query("select 1");
    },
    close: () => pool.end(),
  };
}

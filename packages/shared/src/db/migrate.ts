// 마이그레이션 실행기 (명세 7장 1, 공통 규약 9).
// - 파일: `packages/shared/db/migrations/YYYYMMDDHHmm_설명.sql`과 되돌리기 `….down.sql` 한 쌍.
// - 적용 기록은 업무 표와 섞이지 않게 별도 스키마 `migrations.applied`에 둡니다.
// - 이미 적용한 파일은 건너뜁니다(운영은 배포마다 ArgoCD PreSync Job으로 돕니다).
// - 파일마다 한 트랜잭션입니다. 여러 Pod가 함께 돌아도 advisory lock으로 하나만 적용합니다.
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type pg from "pg";

/** 저장소의 마이그레이션 폴더. `src/db`와 `dist/db` 어디서 읽어도 같은 곳입니다. */
export const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "db", "migrations");

const NAME = /^(\d{12})_[a-z0-9_]+$/;
const LOCK_KEY = 79_000_001;

export interface Migration {
  name: string;
  up: string;
  down: string;
}

export async function loadMigrations(dir: string = MIGRATIONS_DIR): Promise<Migration[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql"));
  const ups = files.filter((f) => !f.endsWith(".down.sql")).sort();
  const migrations: Migration[] = [];
  for (const file of ups) {
    const name = file.slice(0, -".sql".length);
    if (!NAME.test(name)) throw new Error(`마이그레이션 파일 이름이 규칙(YYYYMMDDHHmm_설명.sql)과 다릅니다: ${file}`);
    if (!files.includes(`${name}.down.sql`)) throw new Error(`되돌리기 파일이 없습니다: ${name}.down.sql`);
    migrations.push({ name, up: await readFile(join(dir, file), "utf8"), down: await readFile(join(dir, `${name}.down.sql`), "utf8") });
  }
  for (const f of files.filter((f) => f.endsWith(".down.sql"))) {
    if (!ups.includes(f.replace(/\.down\.sql$/, ".sql"))) throw new Error(`짝이 없는 되돌리기 파일입니다: ${f}`);
  }
  return migrations;
}

type Queryable = Pick<pg.ClientBase, "query">;

async function withLock<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
    await client.query("CREATE SCHEMA IF NOT EXISTS migrations");
    await client.query(
      "CREATE TABLE IF NOT EXISTS migrations.applied (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    return await fn(client);
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
    client.release();
  }
}

async function applied(client: Queryable): Promise<string[]> {
  const res = await client.query<{ name: string }>("SELECT name FROM migrations.applied ORDER BY name");
  return res.rows.map((r) => r.name);
}

async function inTransaction(client: pg.PoolClient, fn: () => Promise<void>): Promise<void> {
  await client.query("BEGIN");
  try {
    await fn();
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

/** 적용하지 않은 마이그레이션을 모두 올립니다. 올린 이름을 돌려줍니다. */
export async function migrateUp(pool: pg.Pool, migrations?: Migration[]): Promise<string[]> {
  const all = migrations ?? (await loadMigrations());
  return withLock(pool, async (client) => {
    const done = new Set(await applied(client));
    const ran: string[] = [];
    for (const m of all) {
      if (done.has(m.name)) continue;
      await inTransaction(client, async () => {
        await client.query(m.up);
        await client.query("INSERT INTO migrations.applied (name) VALUES ($1)", [m.name]);
      });
      ran.push(m.name);
    }
    return ran;
  });
}

/** 마지막으로 적용한 마이그레이션부터 `steps`개를 되돌립니다. 되돌린 이름을 돌려줍니다. */
export async function migrateDown(pool: pg.Pool, steps = 1, migrations?: Migration[]): Promise<string[]> {
  const all = migrations ?? (await loadMigrations());
  return withLock(pool, async (client) => {
    const done = (await applied(client)).reverse().slice(0, steps);
    for (const name of done) {
      const m = all.find((x) => x.name === name);
      if (!m) throw new Error(`적용 기록에 있지만 파일이 없습니다: ${name}`);
      await inTransaction(client, async () => {
        await client.query(m.down);
        await client.query("DELETE FROM migrations.applied WHERE name = $1", [name]);
      });
    }
    return done;
  });
}

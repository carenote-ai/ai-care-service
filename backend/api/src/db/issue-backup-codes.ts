// 관리자 백업 코드 발급 (이슈 #172, 명세 02 F-AUTH-12). 운영은 api 파드 안에서 `kubectl exec`로 `node dist/db/issue-backup-codes.js <계정 ID>`(`src/auth/README.md`),
// 로컬은 `pnpm --filter @ai-care/api admin:backup-codes <계정 ID>`. 자세한 내용은 `src/auth/issue-backup-codes.ts`.
import { createLogger } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { runIssueBackupCodes } from "../auth/issue-backup-codes.js";

const log = createLogger({ service: "api-issue-backup-codes" });

process.exitCode = await runIssueBackupCodes({
  args: process.argv.slice(2),
  env: process.env,
  logger: log,
  openDb: (url) => {
    const pool = new pg.Pool({ connectionString: url });
    return { db: drizzle(pool, { schema }), close: () => pool.end() };
  },
  write: (text) => void process.stdout.write(text),
});

// `pnpm db:migrate` (올리기), `pnpm db:migrate:down [개수]` (되돌리기, 기본 1개).
// 운영은 api 이미지에서 `node dist/db/migrate.js`로 ArgoCD PreSync Job이 돌립니다(인프라 12/4 답변 5).
// 마이그레이션 파일과 실행기는 `@ai-care/shared/db`에 있습니다.
import { createLogger } from "@ai-care/shared";
import { migrateDown, migrateUp } from "@ai-care/shared/db";
import pg from "pg";

const log = createLogger({ service: "api-migrate" });
const url = process.env.DB_URL;
if (!url) {
  log.error("환경변수를 확인해 주세요: DB_URL");
  process.exit(1);
}

const [command = "up", stepsArg] = process.argv.slice(2);
const pool = new pg.Pool({ connectionString: url });
try {
  if (command === "up") {
    const ran = await migrateUp(pool);
    log.info(ran.length ? "마이그레이션을 올렸습니다" : "올릴 마이그레이션이 없습니다", { migrations: ran });
  } else if (command === "down") {
    const steps = stepsArg === undefined ? 1 : Number(stepsArg);
    if (!Number.isInteger(steps) || steps < 1) throw new Error("되돌릴 개수는 1 이상의 정수입니다.");
    const ran = await migrateDown(pool, steps);
    log.info("마이그레이션을 되돌렸습니다", { migrations: ran });
  } else {
    throw new Error(`알 수 없는 명령: ${command} (up | down [개수])`);
  }
} catch (err) {
  log.error("마이그레이션에 실패했습니다", { err: err instanceof Error ? err.message : String(err) });
  process.exitCode = 1;
} finally {
  await pool.end();
}

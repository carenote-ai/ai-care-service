// 운영 시연 계정과 데이터 넣기 (12/9 회의 결정, 명세 02 F-AUTH-08). 운영은 api 이미지에서 `node dist/db/seed-demo.js`로
// Kubernetes Job이 돌립니다(마이그레이션·첫 관리자 Job과 같은 방식). 로컬은 `pnpm --filter @ai-care/api db:seed-demo`.
//
// 입력 환경변수: `DB_URL`, `SEED_ADMIN_EMAIL`, `SEED_ADMIN_PASSWORD`, `SEED_CARE_WORKER_PASSWORD`, `SEED_SOCIAL_WORKER_PASSWORD`,
// `SEED_GUARDIAN_PASSWORD`(비밀번호는 8자 이상, 영문·숫자 포함). 암호화: `FIELD_ENCRYPTION_KMS_KEY_ID`가 있으면 KMS, 없으면(운영 아님)
// `FIELD_ENCRYPTION_LOCAL_KEY`. 넣는 데이터는 `pnpm db:seed`와 같고 다시 돌려도 중복되지 않습니다.
// 입력이 비었거나 틀리면 키 이름만 알리고 종료 코드 1. 자세한 내용은 `src/seed/README.md`.
import { createLogger } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { runSeedDemo } from "../seed/demo.js";

const log = createLogger({ service: "api-seed-demo" });

process.exitCode = await runSeedDemo({
  env: process.env,
  logger: log,
  openDb: (url) => {
    const pool = new pg.Pool({ connectionString: url });
    return { db: drizzle(pool, { schema }), close: () => pool.end() };
  },
});

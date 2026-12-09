// 운영 첫 관리자 계정 만들기 (이슈 #387). 운영은 api 이미지에서 `node dist/db/create-admin.js`로 Kubernetes Job이 한 번 돌립니다
// (마이그레이션 Job `node dist/db/migrate.js`와 같은 방식). 로컬은 `pnpm --filter @ai-care/api admin:create`.
//
// 입력 환경변수: `DB_URL`, `ADMIN_EMAIL`(로그인 ID), `ADMIN_PASSWORD`(8자 이상, 영문·숫자 포함), `ADMIN_NAME`, `ADMIN_PHONE`.
// 암호화: `FIELD_ENCRYPTION_KMS_KEY_ID`가 있으면 KMS, 없으면(운영 아님) `FIELD_ENCRYPTION_LOCAL_KEY`.
// 활성 관리자가 이미 있으면 아무것도 바꾸지 않고 종료 코드 0. 입력이 비었거나 틀리면 키 이름만 알리고 종료 코드 1.
import { createLogger } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { runCreateAdmin } from "../users/first-admin.js";

const log = createLogger({ service: "api-create-admin" });

process.exitCode = await runCreateAdmin({
  env: process.env,
  logger: log,
  openDb: (url) => {
    const pool = new pg.Pool({ connectionString: url });
    return { db: drizzle(pool, { schema }), close: () => pool.end() };
  },
});

// `pnpm db:seed`: 테스트 계정과 가상 데이터를 넣습니다(#89, 명세 02 F-AUTH-08). 두 번 실행해도 중복되지 않습니다.
// 먼저 `pnpm db:migrate`로 표를 만들어 둡니다. 로컬 개발 DB 전용이며 운영에서는 실행하지 않습니다.
// 운영 시연 계정은 같은 데이터를 KMS 암호화로 넣는 별도 명령 `node dist/db/seed-demo.js`(`src/db/seed-demo.ts`)로 넣습니다.
//
// 비밀번호와 관리자 이메일은 저장소에 없습니다. `infra/local/.env.example`을 `infra/local/.env`로 복사해 `SEED_*` 값을 채웁니다.
// 값이 하나라도 비어 있으면 아무것도 넣지 않고, 빠진 키 이름만 알린 뒤 끝냅니다. 값은 로그와 출력에 쓰지 않습니다.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createFieldCipher, createLogger } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { runLocalActivityBaseline } from "../seed/local-activity-baseline.js";
import { runLocalDemoRecipients } from "../seed/local-demo-recipients.js";
import { runSeed } from "../seed/seed.js";

const log = createLogger({ service: "api-seed" });

// 이미 설정된 환경변수를 덮지 않으므로, 먼저 읽은 `.env`가 `.env.example`보다 앞섭니다(`tools/local-compose.mjs`와 같은 순서).
for (const name of [".env", ".env.example"]) {
  const file = fileURLToPath(new URL(`../../../../infra/local/${name}`, import.meta.url));
  if (existsSync(file)) {
    process.loadEnvFile(file);
  }
}

const REQUIRED_KEYS = [
  "SEED_ADMIN_EMAIL",
  "SEED_ADMIN_PASSWORD",
  "SEED_CARE_WORKER_PASSWORD",
  "SEED_SOCIAL_WORKER_PASSWORD",
  "SEED_GUARDIAN_PASSWORD",
  "FIELD_ENCRYPTION_LOCAL_KEY",
] as const;

async function main(): Promise<void> {
  if (process.env.NODE_ENV === "production") {
    throw new Error("운영 환경에서는 시드를 실행하지 않습니다. 운영 시연 계정은 dist/db/seed-demo.js로 넣습니다.");
  }
  const url = process.env.DB_URL;
  if (!url) {
    throw new Error("환경변수를 확인해 주세요: DB_URL");
  }
  const missing = REQUIRED_KEYS.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    log.warn("시드를 넣지 않았습니다. 아래 환경변수가 비어 있습니다. infra/local/.env에 값을 채워 주세요", { keys: missing });
    return;
  }
  const keyBytes = Buffer.from(process.env.FIELD_ENCRYPTION_LOCAL_KEY as string, "base64");
  if (keyBytes.length !== 32) {
    throw new Error("환경변수를 확인해 주세요: FIELD_ENCRYPTION_LOCAL_KEY (base64로 쓴 32바이트 값이어야 합니다)");
  }
  const adminEmail = process.env.SEED_ADMIN_EMAIL as string;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(adminEmail)) {
    throw new Error("환경변수를 확인해 주세요: SEED_ADMIN_EMAIL (이메일 형식이어야 합니다)");
  }

  const pool = new pg.Pool({ connectionString: url });
  try {
    const deps = { db: drizzle(pool, { schema }), cipher: createFieldCipher({ kind: "local", service: "api", key: keyBytes }), logger: log };
    await runSeed(deps, {
      adminEmail,
      adminPassword: process.env.SEED_ADMIN_PASSWORD as string,
      careWorkerPassword: process.env.SEED_CARE_WORKER_PASSWORD as string,
      socialWorkerPassword: process.env.SEED_SOCIAL_WORKER_PASSWORD as string,
      guardianPassword: process.env.SEED_GUARDIAN_PASSWORD as string,
    });
    // 로컬 시연 전용(#469). `runSeed` 밖에서 불러야 운영 시연 시드(`seed/demo.ts`)에 들어가지 않습니다.
    await runLocalDemoRecipients(deps);
    // 평소 대비 비교를 로컬에서 보려는 지난 8일치 활동 요약(#189). 이것도 로컬 전용입니다.
    const baseline = await runLocalActivityBaseline(deps);
    log.info("평소 대비 확인용 활동 요약을 넣었습니다", { inserted: baseline.inserted, from: baseline.dates[0], to: baseline.dates[baseline.dates.length - 1] });
  } finally {
    await pool.end();
  }
}

try {
  await main();
} catch (err) {
  log.error("시드를 넣지 못했습니다", { err: err instanceof Error ? err.message : String(err) });
  process.exitCode = 1;
}

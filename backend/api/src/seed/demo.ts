import { createFieldCipherFromEnv, type KmsLike, type Logger } from "@ai-care/shared";
import { schema as t } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { errorKindOf, meetsPasswordPolicy } from "../users/first-admin.js";
import { runSeed, type SeedAccounts } from "./seed.js";

// 운영 시연 계정과 데이터 넣기 (12/9 회의 결정, 명세 02 F-AUTH-08).
// 진입점은 `src/db/seed-demo.ts`이고, 운영은 api 이미지에서 `node dist/db/seed-demo.js`로 Kubernetes Job이 돌립니다
// (마이그레이션 Job `node dist/db/migrate.js`, 첫 관리자 Job `node dist/db/create-admin.js`와 같은 방식).
//
// - 넣는 데이터는 로컬 시드(`pnpm db:seed`, `runSeed`)와 같습니다. 로컬 시드 진입점(`src/db/seed.ts`)의 운영 차단은 그대로 두고,
//   운영에서는 이 별도 명령만 씁니다. 그래서 운영에서 시드를 돌리려면 이 명령을 일부러 골라야 합니다.
// - 시드와 달리 `_enc` 암호화는 공통 함수(`createFieldCipherFromEnv`)로 고릅니다: 운영은 KMS이고 키가 없으면 실패합니다(#358·#387과 같음).
// - 입력은 환경변수로만 받습니다(F-AUTH-08 3번). 비었거나 형식이 틀리면 키 이름만 알리고 종료 코드 1. 값은 로그와 출력에 쓰지 않습니다.
// - 다시 돌려도 중복되지 않습니다(`runSeed`가 고정 ID와 `ON CONFLICT DO NOTHING`으로 넣음). 비밀번호만은 환경변수 값으로 맞춥니다.
// - 시드 계정(`TEST-*` 로그인 ID, 고정 ID)만 건드리므로 첫 관리자 명령(#387)이 만든 운영 관리자는 바뀌지 않습니다.

/** 이 명령이 읽는 입력 환경변수. 이름은 로컬 시드와 같습니다. 값은 Secrets Manager → ExternalSecret으로 들어옵니다(인프라). */
export const SEED_DEMO_ENV_KEYS = [
  "DB_URL",
  "SEED_ADMIN_EMAIL",
  "SEED_ADMIN_PASSWORD",
  "SEED_CARE_WORKER_PASSWORD",
  "SEED_SOCIAL_WORKER_PASSWORD",
  "SEED_GUARDIAN_PASSWORD",
] as const;
type SeedDemoEnvKey = (typeof SEED_DEMO_ENV_KEYS)[number];

const PASSWORD_KEYS = ["SEED_ADMIN_PASSWORD", "SEED_CARE_WORKER_PASSWORD", "SEED_SOCIAL_WORKER_PASSWORD", "SEED_GUARDIAN_PASSWORD"] as const;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type SeedDemoInputResult =
  | { ok: true; accounts: SeedAccounts }
  /** `missing`은 비어 있는 키, `invalid`는 형식이 틀린 키. 이름만 담고 값은 담지 않습니다. */
  | { ok: false; missing: SeedDemoEnvKey[]; invalid: SeedDemoEnvKey[] };

/** 환경변수에서 입력을 읽습니다. 이메일 앞뒤 공백은 지우고 비밀번호는 그대로 씁니다. 비밀번호 규칙은 첫 관리자 명령과 같습니다. */
export function readSeedDemoInput(env: NodeJS.ProcessEnv): SeedDemoInputResult {
  const missing = SEED_DEMO_ENV_KEYS.filter((key) => !env[key]?.trim());
  if (missing.length > 0) return { ok: false, missing, invalid: [] };

  const adminEmail = (env.SEED_ADMIN_EMAIL as string).trim();
  const invalid: SeedDemoEnvKey[] = [];
  if (!EMAIL_PATTERN.test(adminEmail)) invalid.push("SEED_ADMIN_EMAIL");
  for (const key of PASSWORD_KEYS) if (!meetsPasswordPolicy(env[key] as string)) invalid.push(key);
  if (invalid.length > 0) return { ok: false, missing: [], invalid };
  return {
    ok: true,
    accounts: {
      adminEmail,
      adminPassword: env.SEED_ADMIN_PASSWORD as string,
      careWorkerPassword: env.SEED_CARE_WORKER_PASSWORD as string,
      socialWorkerPassword: env.SEED_SOCIAL_WORKER_PASSWORD as string,
      guardianPassword: env.SEED_GUARDIAN_PASSWORD as string,
    },
  };
}

export interface RunSeedDemoOptions {
  env: NodeJS.ProcessEnv;
  logger: Logger;
  /** DB 연결을 엽니다. 진입점은 `pg.Pool`로 만들고, 다 쓰면 `close`를 부릅니다. */
  openDb: (url: string) => { db: NodePgDatabase<typeof t>; close: () => Promise<void> };
  /** KMS 클라이언트를 만드는 함수. 기본은 AWS SDK이고 시험에서는 가짜를 넣습니다. */
  createKms?: (region?: string) => KmsLike;
}

/** 명령 하나를 끝까지 돌리고 종료 코드(0 성공, 1 실패)를 돌려줍니다. */
export async function runSeedDemo(options: RunSeedDemoOptions): Promise<0 | 1> {
  const { env, logger } = options;
  const read = readSeedDemoInput(env);
  if (!read.ok) {
    if (read.missing.length > 0) logger.error("시연 데이터를 넣지 않았습니다. 아래 환경변수가 비어 있습니다", { keys: read.missing });
    else logger.error("시연 데이터를 넣지 않았습니다. 아래 환경변수의 형식이 맞지 않습니다", { keys: read.invalid });
    return 1;
  }
  const fieldCipher = createFieldCipherFromEnv("api", { env, ...(options.createKms ? { createKms: options.createKms } : {}) });
  if (!fieldCipher.ok) {
    logger.error("시연 데이터를 넣지 않았습니다. 아래 환경변수가 비어 있거나 맞지 않습니다", { keys: [fieldCipher.missingKey] });
    return 1;
  }

  const { db, close } = options.openDb(env.DB_URL as string);
  try {
    // `runSeed`가 넣은 행 수·비밀번호를 바꾼 로그인 ID(`TEST-*`)·건너뛴 예시를 남깁니다. 값(이메일·비밀번호)은 남기지 않습니다.
    await runSeed({ db, cipher: fieldCipher.cipher, logger }, read.accounts);
    logger.info("시연 계정과 데이터를 넣었습니다. 관리자 TEST-A01의 이메일은 SEED_ADMIN_EMAIL 값입니다", { encryption: fieldCipher.kind });
    return 0;
  } catch (err) {
    // 오류 메시지에는 쿼리 파라미터(해시·암호문)나 KMS 키 ARN이 들어 있을 수 있어 종류만 남깁니다(PR #396 검토).
    logger.error("시연 데이터를 넣지 못했습니다", errorKindOf(err));
    return 1;
  } finally {
    await close();
  }
}

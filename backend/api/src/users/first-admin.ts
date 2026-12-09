import { createFieldCipherFromEnv, hashPassword, type FieldCipher, type KmsLike, type Logger } from "@ai-care/shared";
import { schema as t } from "@ai-care/shared/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

// 운영 첫 관리자 계정 만들기 (이슈 #387, 명세 02 F-AUTH-08 4번 "팀원 계정은 운영 스크립트로 따로 만듭니다").
// 진입점은 `src/db/create-admin.ts`이고, 운영은 api 이미지에서 `node dist/db/create-admin.js`로 Kubernetes Job이 한 번 돌립니다.
//
// - 활성 관리자(`role=ADMIN`, `status=ACTIVE`, 삭제되지 않음)가 하나라도 있으면 아무것도 바꾸지 않고 끝냅니다(종료 코드 0).
// - 없으면 한 트랜잭션에서 관리자 한 명을 만듭니다. 두 Job이 동시에 돌아도 둘이 생기지 않게 트랜잭션 잠금(advisory lock)을 먼저 잡습니다.
// - 입력은 환경변수로만 받고, 값(이메일·비밀번호·전화번호·이름)은 로그와 출력에 쓰지 않습니다. 빠진 키·틀린 키는 이름만 알립니다.
// - `_enc` 암호화는 api와 같은 공통 함수(`createFieldCipherFromEnv`)로 고릅니다: 운영은 KMS, 로컬은 로컬 키.
// - 시드(`db:seed`)와 달리 운영에서도 돕니다. 대상자·배정 같은 계정 밖 데이터는 넣지 않습니다.

/** 이 명령이 읽는 입력 환경변수. 값은 Secrets Manager → ExternalSecret으로 들어옵니다(인프라). */
export const FIRST_ADMIN_ENV_KEYS = ["DB_URL", "ADMIN_EMAIL", "ADMIN_PASSWORD", "ADMIN_NAME", "ADMIN_PHONE"] as const;
type FirstAdminEnvKey = (typeof FIRST_ADMIN_ENV_KEYS)[number];

/** 약관 버전. 시드(`src/seed/seed.ts`)와 같은 값입니다. 시드 코드는 바꾸지 않기로 해서(#387) 값을 따로 둡니다. */
export const FIRST_ADMIN_TERMS_VERSION = "v1";

/** 동시에 돈 두 Job이 관리자를 둘 만들지 않게 잡는 트랜잭션 잠금 번호. 다른 곳에서 쓰지 않는 고정값입니다. */
export const FIRST_ADMIN_LOCK_KEY = 387_000_001;

export interface FirstAdminInput {
  email: string;
  password: string;
  name: string;
  phone: string;
}

export type FirstAdminInputResult =
  | { ok: true; input: FirstAdminInput }
  /** `missing`은 비어 있는 키, `invalid`는 형식이 틀린 키. 이름만 담고 값은 담지 않습니다. */
  | { ok: false; missing: FirstAdminEnvKey[]; invalid: FirstAdminEnvKey[] };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_PATTERN = /^[0-9][0-9-]{7,18}[0-9]$/;

/**
 * 비밀번호 규칙: 8자 이상, 영문·숫자 포함 (명세 02 F-AUTH-01 `[제안]`, 05장 `CM-011`과 같음).
 * 가입·변경 API에 아직 같은 검사 함수가 없어 여기에 둡니다.
 */
export function meetsPasswordPolicy(password: string): boolean {
  return password.length >= 8 && /[A-Za-z]/.test(password) && /[0-9]/.test(password);
}

/** 환경변수에서 입력을 읽습니다. 값 앞뒤 공백은 지웁니다(비밀번호는 그대로 씁니다). */
export function readFirstAdminInput(env: NodeJS.ProcessEnv): FirstAdminInputResult {
  const missing = FIRST_ADMIN_ENV_KEYS.filter((key) => !env[key]?.trim());
  if (missing.length > 0) return { ok: false, missing, invalid: [] };

  const email = (env.ADMIN_EMAIL as string).trim();
  const password = env.ADMIN_PASSWORD as string;
  const name = (env.ADMIN_NAME as string).trim();
  const phone = (env.ADMIN_PHONE as string).trim();
  const invalid: FirstAdminEnvKey[] = [];
  if (!EMAIL_PATTERN.test(email)) invalid.push("ADMIN_EMAIL");
  if (!meetsPasswordPolicy(password)) invalid.push("ADMIN_PASSWORD");
  if (name.length > 50) invalid.push("ADMIN_NAME");
  if (!PHONE_PATTERN.test(phone)) invalid.push("ADMIN_PHONE");
  if (invalid.length > 0) return { ok: false, missing: [], invalid };
  return { ok: true, input: { email, password, name, phone } };
}

export type CreateFirstAdminResult =
  /** 새로 만든 관리자의 계정 ID(UUID) */
  | { status: "created"; userId: string }
  /** 활성 관리자가 이미 있어 아무것도 바꾸지 않음 */
  | { status: "exists" }
  /** 같은 로그인 ID를 다른 계정(정지·삭제된 관리자 포함)이 쓰고 있어 만들지 않음 */
  | { status: "login_id_taken" };

export interface CreateFirstAdminDeps {
  db: NodePgDatabase<typeof t>;
  cipher: FieldCipher;
}

/**
 * 활성 관리자가 없을 때만 관리자 한 명을 만듭니다. 로그인 ID는 이메일입니다(명세 02 F-AUTH-01 "로그인 ID(이메일 형식)").
 * 잠금을 잡은 뒤 다시 확인하므로, 동시에 불러도 관리자는 한 명만 생깁니다.
 */
export async function createFirstAdmin(deps: CreateFirstAdminDeps, input: FirstAdminInput): Promise<CreateFirstAdminResult> {
  const { db, cipher } = deps;
  // 암호화·해시는 트랜잭션 밖에서 미리 합니다(KMS 호출 동안 잠금을 오래 잡지 않게).
  const [passwordHash, phoneEnc, emailEnc] = await Promise.all([
    hashPassword(input.password),
    cipher.encrypt("phone", input.phone),
    cipher.encrypt("email", input.email),
  ]);

  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${FIRST_ADMIN_LOCK_KEY})`);
    const [active] = await tx
      .select({ id: t.users.id })
      .from(t.users)
      .where(and(eq(t.users.role, "ADMIN"), eq(t.users.status, "ACTIVE"), isNull(t.users.deletedAt)))
      .limit(1);
    if (active) return { status: "exists" } as const;

    const now = new Date();
    const created = await tx
      .insert(t.users)
      .values({
        loginId: input.email,
        passwordHash,
        name: input.name,
        phoneEnc,
        role: "ADMIN",
        status: "ACTIVE",
        agencyId: null,
        emailEnc,
        termsVersion: FIRST_ADMIN_TERMS_VERSION,
        termsAgreedAt: now,
        mustChangePassword: false,
      })
      .onConflictDoNothing({ target: t.users.loginId })
      .returning({ id: t.users.id });
    const [row] = created;
    if (!row) return { status: "login_id_taken" } as const;
    return { status: "created", userId: row.id } as const;
  });
}

export interface RunCreateAdminOptions {
  env: NodeJS.ProcessEnv;
  logger: Logger;
  /** DB 연결을 엽니다. 진입점은 `pg.Pool`로 만들고, 다 쓰면 `close`를 부릅니다. */
  openDb: (url: string) => { db: NodePgDatabase<typeof t>; close: () => Promise<void> };
  /** KMS 클라이언트를 만드는 함수. 기본은 AWS SDK이고 시험에서는 가짜를 넣습니다. */
  createKms?: (region?: string) => KmsLike;
}

/**
 * 오류의 종류만 꺼냅니다. 메시지는 남기지 않습니다.
 * drizzle `DrizzleQueryError`의 메시지에는 쿼리 파라미터(이메일 원문·이름·해시·암호문)가 들어 있고,
 * AWS SDK 오류 메시지에는 역할·키 ARN이 들어 있기 때문입니다(PR #396 검토).
 * PG 오류 코드는 drizzle이 감싼 원인(`cause`)에 있어 함께 봅니다. 코드는 영문·숫자·밑줄로 된 값만 남깁니다.
 */
export function errorKindOf(err: unknown): { errType: string; errName?: string; errCode?: string } {
  if (!(err instanceof Error)) return { errType: typeof err };
  const safe = (v: unknown) => (typeof v === "string" && /^[A-Za-z0-9_]{1,64}$/.test(v) ? v : undefined);
  const cause = (err as { cause?: unknown }).cause;
  const code = safe((err as { code?: unknown }).code) ?? safe(cause instanceof Object ? (cause as { code?: unknown }).code : undefined);
  const name = safe(err.name);
  return {
    errType: err.constructor.name,
    ...(name && name !== err.constructor.name ? { errName: name } : {}),
    ...(code ? { errCode: code } : {}),
  };
}

/** 명령 하나를 끝까지 돌리고 종료 코드(0 성공·이미 있음, 1 실패)를 돌려줍니다. */
export async function runCreateAdmin(options: RunCreateAdminOptions): Promise<0 | 1> {
  const { env, logger } = options;
  const read = readFirstAdminInput(env);
  if (!read.ok) {
    if (read.missing.length > 0) logger.error("관리자를 만들지 않았습니다. 아래 환경변수가 비어 있습니다", { keys: read.missing });
    else logger.error("관리자를 만들지 않았습니다. 아래 환경변수의 형식이 맞지 않습니다", { keys: read.invalid });
    return 1;
  }
  const fieldCipher = createFieldCipherFromEnv("api", { env, ...(options.createKms ? { createKms: options.createKms } : {}) });
  if (!fieldCipher.ok) {
    logger.error("관리자를 만들지 않았습니다. 아래 환경변수가 비어 있거나 맞지 않습니다", { keys: [fieldCipher.missingKey] });
    return 1;
  }

  const { db, close } = options.openDb(env.DB_URL as string);
  try {
    const result = await createFirstAdmin({ db, cipher: fieldCipher.cipher }, read.input);
    if (result.status === "exists") {
      logger.info("이미 관리자가 있습니다. 아무것도 바꾸지 않았습니다");
      return 0;
    }
    if (result.status === "login_id_taken") {
      logger.error("관리자를 만들지 않았습니다. ADMIN_EMAIL과 같은 로그인 ID를 다른 계정이 쓰고 있습니다", { keys: ["ADMIN_EMAIL"] });
      return 1;
    }
    // 로그인 ID는 이메일이라 남기지 않고 계정 ID만 남깁니다.
    logger.info("첫 관리자 계정을 만들었습니다. 로그인 ID는 ADMIN_EMAIL 값입니다", { userId: result.userId, encryption: fieldCipher.kind });
    return 0;
  } catch (err) {
    logger.error("관리자를 만들지 못했습니다", errorKindOf(err));
    return 1;
  } finally {
    await close();
  }
}

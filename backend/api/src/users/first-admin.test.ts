import { createLogger } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import { errorKindOf, FIRST_ADMIN_ENV_KEYS, meetsPasswordPolicy, readFirstAdminInput, runCreateAdmin } from "./first-admin.js";

// 이슈 #387: DB 없이 확인하는 입력 검사. DB까지 닿는 경우는 `first-admin.db.test.ts`(TEST_DB_URL)에서 봅니다.
// 값은 모두 시험용 가짜입니다.

const VALID = {
  DB_URL: "postgres://user:pw@localhost:5432/never-used",
  ADMIN_EMAIL: "first-admin@example.test",
  ADMIN_PASSWORD: "fake-pass-1234",
  ADMIN_NAME: "가상관리자",
  ADMIN_PHONE: "010-0000-0099",
};

const runWith = async (env: NodeJS.ProcessEnv) => {
  const lines: string[] = [];
  let opened = false;
  const code = await runCreateAdmin({
    env,
    logger: createLogger({ service: "test", write: (line) => void lines.push(line) }),
    openDb: () => {
      opened = true;
      throw new Error("DB를 열면 안 됩니다");
    },
  });
  return { code, output: lines.join("\n"), opened };
};

describe("첫 관리자 입력 검사 (#387)", () => {
  it("비밀번호 규칙: 8자 이상, 영문·숫자 포함", () => {
    expect(meetsPasswordPolicy("abcd1234")).toBe(true);
    expect(meetsPasswordPolicy("abc1234")).toBe(false);
    expect(meetsPasswordPolicy("abcdefgh")).toBe(false);
    expect(meetsPasswordPolicy("12345678")).toBe(false);
  });

  it("값이 모두 맞으면 앞뒤 공백을 지운 입력을 돌려준다", () => {
    const result = readFirstAdminInput({ ...VALID, ADMIN_EMAIL: `  ${VALID.ADMIN_EMAIL} ` });
    expect(result).toEqual({
      ok: true,
      input: { email: VALID.ADMIN_EMAIL, password: VALID.ADMIN_PASSWORD, name: VALID.ADMIN_NAME, phone: VALID.ADMIN_PHONE },
    });
  });

  it("입력 키가 하나라도 없으면 빠진 키 이름만 알리고 종료 코드 1, DB는 열지 않는다", async () => {
    for (const key of FIRST_ADMIN_ENV_KEYS) {
      const env: NodeJS.ProcessEnv = { ...VALID, FIELD_ENCRYPTION_LOCAL_KEY: Buffer.alloc(32, 1).toString("base64") };
      delete env[key];
      const { code, output, opened } = await runWith(env);
      expect(code, key).toBe(1);
      expect(opened).toBe(false);
      expect(output).toContain(key);
      for (const [k, value] of Object.entries(VALID)) {
        if (k !== "DB_URL") expect(output).not.toContain(value);
      }
    }
  });

  it("빈 문자열·공백만 있는 값도 빠진 것으로 본다", () => {
    expect(readFirstAdminInput({ ...VALID, ADMIN_NAME: "   ", ADMIN_PHONE: "" })).toEqual({ ok: false, missing: ["ADMIN_NAME", "ADMIN_PHONE"], invalid: [] });
  });

  it("비밀번호 규칙을 어기면 키 이름만 알리고 종료 코드 1", async () => {
    const env = { ...VALID, ADMIN_PASSWORD: "onlyletters", FIELD_ENCRYPTION_LOCAL_KEY: Buffer.alloc(32, 1).toString("base64") };
    const { code, output, opened } = await runWith(env);
    expect(code).toBe(1);
    expect(opened).toBe(false);
    expect(output).toContain("ADMIN_PASSWORD");
    expect(output).not.toContain("onlyletters");
  });

  it("이메일·전화번호 형식이 틀리면 그 키 이름만 알린다", () => {
    expect(readFirstAdminInput({ ...VALID, ADMIN_EMAIL: "not-an-email", ADMIN_PHONE: "phone" })).toEqual({
      ok: false,
      missing: [],
      invalid: ["ADMIN_EMAIL", "ADMIN_PHONE"],
    });
  });

  it("운영에서 KMS 키 ID가 없으면 로컬 키가 있어도 만들지 않고 키 이름만 알린다", async () => {
    const env = { ...VALID, NODE_ENV: "production", FIELD_ENCRYPTION_LOCAL_KEY: Buffer.alloc(32, 1).toString("base64") };
    const { code, output, opened } = await runWith(env);
    expect(code).toBe(1);
    expect(opened).toBe(false);
    expect(output).toContain("FIELD_ENCRYPTION_KMS_KEY_ID");
  });

  it("KMS 오류가 나면 종료 코드 1이고, 오류 메시지 속 역할·키 ARN과 입력값은 로그에 없다 (PR #396 검토)", async () => {
    const roleArn = "arn:aws:sts::000000000000:assumed-role/fake-role/fake-session";
    const keyArn = "arn:aws:kms:ap-northeast-2:000000000000:key/fake-key";
    class AccessDeniedException extends Error {
      override name = "AccessDeniedException";
    }
    const lines: string[] = [];
    const code = await runCreateAdmin({
      env: { ...VALID, NODE_ENV: "production", FIELD_ENCRYPTION_KMS_KEY_ID: keyArn },
      logger: createLogger({ service: "test", write: (line) => void lines.push(line) }),
      openDb: () => ({ db: {} as never, close: async () => undefined }),
      createKms: () => ({
        encrypt: async () => {
          throw new AccessDeniedException(`User: ${roleArn} is not authorized to perform: kms:Encrypt on resource: ${keyArn} (${VALID.ADMIN_EMAIL})`);
        },
        decrypt: async () => {
          throw new Error("쓰지 않음");
        },
      }),
    });
    const output = lines.join("\n");
    expect(code).toBe(1);
    expect(output).toContain("AccessDeniedException");
    expect(output).not.toContain(roleArn);
    expect(output).not.toContain(keyArn);
    expect(output).not.toContain("arn:aws");
    for (const [k, value] of Object.entries(VALID)) {
      if (k !== "DB_URL") expect(output).not.toContain(value);
    }
  });

  it("errorKindOf는 메시지를 버리고 종류와 원인의 코드만 남긴다", () => {
    const pgError = Object.assign(new Error("secret in pg message"), { code: "23514" });
    const wrapped = new Error("Failed query: insert ...\nparams: first-admin@example.test", { cause: pgError });
    expect(errorKindOf(wrapped)).toEqual({ errType: "Error", errCode: "23514" });
    expect(errorKindOf(Object.assign(new Error("x"), { code: "has space 010-0000-0099" }))).toEqual({ errType: "Error" });
    expect(errorKindOf("문자열 오류")).toEqual({ errType: "string" });
  });

  it("로컬에서 암호화 키가 없으면 키 이름만 알린다", async () => {
    const { code, output } = await runWith({ ...VALID });
    expect(code).toBe(1);
    expect(output).toContain("FIELD_ENCRYPTION_LOCAL_KEY");
  });
});

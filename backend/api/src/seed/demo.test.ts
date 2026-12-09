import { describe, expect, it } from "vitest";
import { readSeedDemoInput } from "./demo.js";

// 운영 시연 시드 명령의 입력 읽기. 값은 이 시험에서만 쓰는 가짜입니다.
const valid = {
  DB_URL: "postgres://user:pw@127.0.0.1:1/never-used",
  SEED_ADMIN_EMAIL: " demo-admin@example.test ",
  SEED_ADMIN_PASSWORD: "fakeAdmin1",
  SEED_CARE_WORKER_PASSWORD: "fakeCare1",
  SEED_SOCIAL_WORKER_PASSWORD: "fakeSocial1",
  SEED_GUARDIAN_PASSWORD: "fakeGuard1",
};

describe("readSeedDemoInput", () => {
  it("값이 모두 맞으면 계정 입력을 돌려주고 이메일 앞뒤 공백을 지운다", () => {
    const read = readSeedDemoInput(valid);
    expect(read).toEqual({
      ok: true,
      accounts: {
        adminEmail: "demo-admin@example.test",
        adminPassword: "fakeAdmin1",
        careWorkerPassword: "fakeCare1",
        socialWorkerPassword: "fakeSocial1",
        guardianPassword: "fakeGuard1",
      },
    });
  });

  it("비었거나 공백뿐인 키는 이름만 missing에 담는다", () => {
    const read = readSeedDemoInput({ ...valid, DB_URL: "", SEED_GUARDIAN_PASSWORD: "   " });
    expect(read).toEqual({ ok: false, missing: ["DB_URL", "SEED_GUARDIAN_PASSWORD"], invalid: [] });
  });

  it("이메일 형식과 비밀번호 규칙(8자 이상, 영문·숫자 포함)이 틀린 키는 이름만 invalid에 담는다", () => {
    const read = readSeedDemoInput({ ...valid, SEED_ADMIN_EMAIL: "not-an-email", SEED_CARE_WORKER_PASSWORD: "short1", SEED_SOCIAL_WORKER_PASSWORD: "onlyletters" });
    expect(read).toEqual({ ok: false, missing: [], invalid: ["SEED_ADMIN_EMAIL", "SEED_CARE_WORKER_PASSWORD", "SEED_SOCIAL_WORKER_PASSWORD"] });
  });
});

import { describe, expect, it } from "vitest";
import { ARGON2_PARAMS, hashPassword, verifyPassword } from "./password.js";

// 비밀번호 값은 시험용 가짜입니다.
const PASSWORD = "test-only-password-1";

describe("hashPassword / verifyPassword (G-109)", () => {
  it("argon2id 형식이고 명세의 최소 매개변수 이상이다", async () => {
    const hash = await hashPassword(PASSWORD);
    const parsed = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(hash);
    expect(parsed).not.toBeNull();
    // 명세 07장: 메모리 19MiB(=19456KiB)·반복 2·병렬 1 이상
    expect(Number(parsed![1])).toBeGreaterThanOrEqual(19 * 1024);
    expect(Number(parsed![2])).toBeGreaterThanOrEqual(2);
    expect(Number(parsed![3])).toBeGreaterThanOrEqual(1);
    expect(ARGON2_PARAMS.memoryKiB).toBeGreaterThanOrEqual(19 * 1024);
  });

  it("해시에 비밀번호 원문이 들어 있지 않고, 같은 비밀번호도 호출마다 다른 값이다", async () => {
    const [a, b] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)]);
    expect(a).not.toContain(PASSWORD);
    expect(a).not.toBe(b);
  });

  it("맞는 비밀번호는 true, 틀린 비밀번호는 false", async () => {
    const hash = await hashPassword(PASSWORD);
    await expect(verifyPassword(PASSWORD, hash)).resolves.toBe(true);
    await expect(verifyPassword(`${PASSWORD}x`, hash)).resolves.toBe(false);
    await expect(verifyPassword("", hash)).resolves.toBe(false);
  });

  it("한글 비밀번호도 확인한다", async () => {
    const hash = await hashPassword("가나다-비밀번호-1");
    await expect(verifyPassword("가나다-비밀번호-1", hash)).resolves.toBe(true);
    await expect(verifyPassword("가나다-비밀번호-2", hash)).resolves.toBe(false);
  });

  it("해시 형식이 틀리면 던지지 않고 false", async () => {
    for (const bad of ["", "argon2id$test", "$argon2i$v=19$m=19456,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2g", "$argon2id$v=19$m=0,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2g", "$argon2id$v=19$m=99999999,t=2,p=1$c2FsdHNhbHQ$aGFzaGhhc2g"]) {
      await expect(verifyPassword(PASSWORD, bad)).resolves.toBe(false);
    }
  });
});

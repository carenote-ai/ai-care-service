import { argon2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

// 비밀번호 해시 (이슈 #82, G-109, 명세 07장 `users.password_hash`, 부록 B 238번 — 보안 파트 검토 전).
// argon2id(메모리 19MiB·반복 2·병렬 1 이상)로 만들고 확인하는 함수를 이 파일 하나로 둡니다.
// 가입(#86)·시드(#89)·비밀번호 초기화·변경(#163)과 로그인(#82)이 같은 함수를 씁니다.
// Node 내장 `crypto.argon2`를 써서 새 의존성을 더하지 않습니다.
// 저장 형식은 PHC 문자열(`$argon2id$v=19$m=…,t=…,p=…$<salt>$<hash>`)입니다. 비밀번호 원문은 로그에 남기지 않습니다.

const argon2Async = promisify(argon2);

/** 명세가 정한 최소값입니다(메모리 19MiB = 19456KiB, 반복 2, 병렬 1). 이 값 이상으로만 올립니다. */
export const ARGON2_PARAMS = { memoryKiB: 19_456, passes: 2, parallelism: 1 } as const;
const SALT_BYTES = 16;
const TAG_BYTES = 32;
const ARGON2_VERSION = 19;

// 저장된 값이 이상해도 서버가 메모리·시간을 끝없이 쓰지 않게 거는 위쪽 한계입니다.
const MAX_MEMORY_KIB = 1_048_576;
const MAX_PASSES = 20;
const MAX_PARALLELISM = 16;

const PHC_PATTERN = /^\$argon2id\$v=(\d+)\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

interface Argon2Settings {
  memoryKiB: number;
  passes: number;
  parallelism: number;
}

async function derive(password: string, salt: Buffer, settings: Argon2Settings, tagLength: number): Promise<Buffer> {
  const result = await argon2Async("argon2id", {
    message: Buffer.from(password, "utf8"),
    nonce: salt,
    memory: settings.memoryKiB,
    passes: settings.passes,
    parallelism: settings.parallelism,
    tagLength,
  });
  return Buffer.from(result);
}

const b64 = (value: Buffer) => value.toString("base64").replace(/=+$/, "");

/** 비밀번호를 argon2id로 해시합니다. 같은 비밀번호도 호출마다 다른 값이 나옵니다(무작위 salt). */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const tag = await derive(password, salt, ARGON2_PARAMS, TAG_BYTES);
  const { memoryKiB, passes, parallelism } = ARGON2_PARAMS;
  return `$argon2id$v=${ARGON2_VERSION}$m=${memoryKiB},t=${passes},p=${parallelism}$${b64(salt)}$${b64(tag)}`;
}

/** 비밀번호가 해시와 맞는지 확인합니다. 해시 형식이 틀리거나 argon2id가 아니면 던지지 않고 `false`입니다. */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  const match = PHC_PATTERN.exec(hash);
  if (!match) {
    return false;
  }
  const [, version, m, t, p, saltPart, tagPart] = match as unknown as [string, string, string, string, string, string, string, string];
  const settings = { memoryKiB: Number(m), passes: Number(t), parallelism: Number(p) };
  if (
    Number(version) !== ARGON2_VERSION ||
    settings.memoryKiB < 8 * settings.parallelism ||
    settings.memoryKiB > MAX_MEMORY_KIB ||
    settings.passes < 1 ||
    settings.passes > MAX_PASSES ||
    settings.parallelism < 1 ||
    settings.parallelism > MAX_PARALLELISM
  ) {
    return false;
  }
  const salt = Buffer.from(saltPart, "base64");
  const expected = Buffer.from(tagPart, "base64");
  if (salt.length < 8 || expected.length < 4) {
    return false;
  }
  try {
    const actual = await derive(password, salt, settings, expected.length);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

import { createHash, randomInt } from "node:crypto";

// 관리자 1회용 백업 코드 (명세 02 F-AUTH-12, 7장 `admin_backup_codes`, 이슈 #172 — 보안 확인 전).
// 코드는 운영 스크립트가 만들어 터미널에 한 번만 보여 주고, DB에는 `hashBackupCode`의 값만 둡니다. 원문은 로그·감사 로그·알림에 넣지 않습니다.
//
// 이 파일에서 정한 것(명세에 없어 `[제안]`, PR #172 본문 "확인이 필요한 점"):
// - 모양: 헷갈리는 글자(0·O·1·I·L·U)를 뺀 30자 가운데 16자(약 78비트)를 4자씩 `-`로 이은 것. 예: `7K3M-QX9P-RT4W-H2NV`
// - 해시: 계정 번호와 정규화한 코드를 이은 문자열의 SHA-256. 코드가 무작위 약 78비트라 salt 없이도 원문을 되찾기 어렵고,
//   같은 값을 다시 만들 수 있어야 (`user_id`, `code_hash`) 유일 제약(7장 5)과 조건부 사용 처리가 됩니다.

/** 계정마다 발급하는 개수 (F-AUTH-12 1번 "10개"). 설정 파일에 키가 없어 여기 둡니다(PR 본문에 적음). */
export const BACKUP_CODE_COUNT = 10;

/** Crockford base32(I·L·O·U 없음)에서 0·1까지 뺀 30자. 종이에 옮겨 적을 때 헷갈리지 않게 합니다. */
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTVWXYZ";
const GROUPS = 4;
const GROUP_LENGTH = 4;

/** 새 백업 코드 하나(예: `7K3M-QX9P-RT4W-H2NV`). 무작위 값은 `crypto.randomInt`로 뽑습니다. */
export function generateBackupCode(): string {
  const groups: string[] = [];
  for (let g = 0; g < GROUPS; g += 1) {
    let group = "";
    for (let i = 0; i < GROUP_LENGTH; i += 1) {
      group += ALPHABET[randomInt(ALPHABET.length)];
    }
    groups.push(group);
  }
  return groups.join("-");
}

/**
 * 입력한 코드를 비교용으로 바꿉니다. 공백·`-`를 지우고 대문자로 바꿉니다. 모양이 틀리면 null입니다.
 */
export function normalizeBackupCode(input: string): string | null {
  const compact = input.replace(/[\s-]/g, "").toUpperCase();
  if (compact.length !== GROUPS * GROUP_LENGTH) return null;
  for (const ch of compact) {
    if (!ALPHABET.includes(ch)) return null;
  }
  return compact;
}

/** DB(`admin_backup_codes.code_hash`)에 두는 값. 정규화한 코드에 계정 번호를 섞습니다. 모양이 틀리면 null입니다. */
export function hashBackupCode(userId: string, code: string): string | null {
  const normalized = normalizeBackupCode(code);
  if (normalized === null) return null;
  return createHash("sha256").update(`${userId}:${normalized}`).digest("hex");
}

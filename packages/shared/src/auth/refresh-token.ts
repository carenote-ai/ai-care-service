import { createHash, randomBytes } from "node:crypto";

// 갱신 토큰 (이슈 #82, G-108, 명세 02 F-AUTH-04 — 보안 파트 검토 전).
// 무작위 256비트 문자열이고 DB(`refresh_tokens.token_hash`)에는 SHA-256 해시만 둡니다. 값은 로그·저장소에 남기지 않습니다.

const REFRESH_TOKEN_BYTES = 32;

/** 새 갱신 토큰(무작위 256비트, base64url 43자) */
export function generateRefreshToken(): string {
  return randomBytes(REFRESH_TOKEN_BYTES).toString("base64url");
}

/** DB에 두는 값. 토큰 자체가 무작위 256비트라 salt 없는 SHA-256으로 충분합니다. */
export function hashRefreshToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

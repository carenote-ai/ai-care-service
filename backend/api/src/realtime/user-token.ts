import { createHmac, timingSafeEqual } from "node:crypto";
import type { Role } from "@ai-care/contracts";

// 사용자 접근 토큰 풀기 — 중간발표 임시 구현.
// 12/10 통합 때 #82(로그인·토큰)의 검증 함수(`packages/shared/src/auth/`, `backend/api/src/auth/`)로 바꿉니다. 이 파일은 그때 지웁니다.
// 형식은 명세 06장 1·F-AUTH-04(부록 B 237번)를 따릅니다: JWT HS256, 내용 `sub`(사용자 ID)·`role`·`typ`(`USER`)·`exp`(초), 키 `AUTH_JWT_SECRET`.

export interface UserTokenClaims {
  userId: string;
  role: Role;
  /** 접근 토큰이 만료되는 시각 */
  expiresAt: Date;
}

/** 토큰 → 내용 또는 null(서명·형식·종류가 틀림). 만료 여부는 부르는 쪽이 `expiresAt`으로 봅니다. */
export type UserTokenVerifier = (token: string) => UserTokenClaims | null;

const ROLES: readonly string[] = ["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN", "ADMIN", "RECIPIENT"];
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
const sign = (input: string, secret: string) => createHmac("sha256", secret).update(input).digest();

function decodeJson(part: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** 시험이 사용자 토큰을 만들 때 씁니다. 토큰 값은 저장소와 로그에 남기지 않습니다. */
export function signUserToken(claims: { userId: string; role: Role; expiresAt: Date }, secret: string): string {
  const input = `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    sub: claims.userId,
    role: claims.role,
    typ: "USER",
    exp: Math.floor(claims.expiresAt.getTime() / 1000),
  })}`;
  return `${input}.${sign(input, secret).toString("base64url")}`;
}

/** `secret`이 없으면 모든 토큰을 거부합니다(기동은 막지 않음). */
export function createUserTokenVerifier(secret: string | undefined): UserTokenVerifier {
  return (token) => {
    if (!secret) {
      return null;
    }
    const parts = token.split(".");
    if (parts.length !== 3) {
      return null;
    }
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
    if (decodeJson(headerPart)?.alg !== "HS256") {
      return null;
    }
    const expected = sign(`${headerPart}.${payloadPart}`, secret);
    const actual = Buffer.from(signaturePart, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return null;
    }
    const payload = decodeJson(payloadPart);
    if (
      payload?.typ !== "USER" ||
      typeof payload.sub !== "string" ||
      typeof payload.role !== "string" ||
      !ROLES.includes(payload.role) ||
      typeof payload.exp !== "number"
    ) {
      return null;
    }
    return { userId: payload.sub, role: payload.role as Role, expiresAt: new Date(payload.exp * 1000) };
  };
}

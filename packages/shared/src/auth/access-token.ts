import { createHmac, timingSafeEqual } from "node:crypto";
import { Role, Uuid } from "@ai-care/contracts";

// 사용자 접근 토큰 (이슈 #82, G-108, 명세 02 F-AUTH-04, 06장 1, 부록 B 237번 — 보안 파트 검토 전).
// JWT(HS256)이고 내용은 `sub`(= userId), `role`, `typ`(`USER`), `exp`뿐입니다. 이름·전화번호·주소를 넣지 않습니다.
// 기기 토큰(`typ` `DEVICE`)과 가리는 값이 `typ`입니다. 서명 키는 환경변수 `AUTH_JWT_SECRET`입니다.
// 유효시간은 부르는 쪽이 설정(`auth.access_token_ttl_min`)에서 읽어 넘깁니다. 이 파일에는 기본값을 두지 않습니다.
// #101의 사용자 WebSocket `AUTH`가 `verifyAccessToken`을 씁니다.

export const ACCESS_TOKEN_TYP = "USER";

export interface AccessTokenClaims {
  userId: string;
  role: Role;
}

export interface IssueAccessTokenOptions {
  secret: string;
  /** 유효시간(분). 설정 `auth.access_token_ttl_min` */
  ttlMin: number;
  /** 시험에서 시각을 고정할 때 씁니다. */
  now?: () => Date;
}

export interface IssuedAccessToken {
  token: string;
  /** 토큰의 `exp`와 같은 시각 */
  expiresAt: Date;
}

export type AccessTokenVerification =
  | { ok: true; claims: AccessTokenClaims; expiresAt: Date }
  /** `EXPIRED`는 서명이 맞는 토큰이 만료된 경우만, 나머지(위조·형식 오류·기기 토큰)는 `INVALID`입니다. */
  | { ok: false; reason: "EXPIRED" | "INVALID" };

const HEADER = { alg: "HS256", typ: "JWT" } as const;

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

/** 접근 토큰을 만듭니다. 토큰 값은 로그·저장소에 남기지 않습니다. */
export function issueAccessToken(claims: AccessTokenClaims, options: IssueAccessTokenOptions): IssuedAccessToken {
  const { secret, ttlMin, now = () => new Date() } = options;
  if (!secret) {
    throw new Error("토큰 서명 키가 없습니다");
  }
  if (!Number.isInteger(ttlMin) || ttlMin <= 0) {
    throw new Error("접근 토큰 유효시간은 1분 이상의 정수여야 합니다");
  }
  const exp = Math.floor(now().getTime() / 1000) + ttlMin * 60;
  const input = `${encode(HEADER)}.${encode({ sub: claims.userId, role: claims.role, typ: ACCESS_TOKEN_TYP, exp })}`;
  return { token: `${input}.${sign(input, secret).toString("base64url")}`, expiresAt: new Date(exp * 1000) };
}

/** 토큰을 확인합니다. 던지지 않고 결과를 돌려줍니다. 서명 키가 없으면 모든 토큰을 `INVALID`로 봅니다. */
export function verifyAccessToken(token: string, options: { secret: string | undefined; now?: () => Date }): AccessTokenVerification {
  const { secret, now = () => new Date() } = options;
  const invalid = { ok: false, reason: "INVALID" } as const;
  if (!secret) {
    return invalid;
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    return invalid;
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  if (decodeJson(headerPart)?.alg !== HEADER.alg) {
    return invalid;
  }
  const expected = sign(`${headerPart}.${payloadPart}`, secret);
  const actual = Buffer.from(signaturePart, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return invalid;
  }
  const payload = decodeJson(payloadPart);
  if (payload?.typ !== ACCESS_TOKEN_TYP) {
    return invalid;
  }
  const sub = Uuid.safeParse(payload.sub);
  const role = Role.safeParse(payload.role);
  if (!sub.success || !role.success || typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    return invalid;
  }
  if (payload.exp * 1000 <= now().getTime()) {
    return { ok: false, reason: "EXPIRED" };
  }
  return { ok: true, claims: { userId: sub.data, role: role.data }, expiresAt: new Date(payload.exp * 1000) };
}

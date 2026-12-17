import { createHmac, timingSafeEqual } from "node:crypto";

// 대상자 폰 토큰 (명세 02 F-AUTH-11, 이슈 #169).
// 사용자 접근 토큰·감지 기기 토큰과 같은 JWT(HS256, 키 `AUTH_JWT_SECRET`)이고 `typ`만 `RECIPIENT_DEVICE`로 가립니다.
// 내용은 `sub`(`recipient_devices.id`)와 `jti`(`recipient_devices.token_id`)뿐입니다. 이름·주소·대상자 ID를 넣지 않습니다.
// 만료(`exp`)는 없습니다. 로그인 유지 30일 규칙을 받지 않고 관리자가 끊을 때까지 씁니다(보안 확인 전).
// 끊김 확인은 토큰이 아니라 요청마다 DB의 `revoked_at`으로 합니다(`recipient-device-auth.ts`).

export const RECIPIENT_DEVICE_TOKEN_TYP = "RECIPIENT_DEVICE";

export interface RecipientDeviceTokenClaims {
  recipientDeviceId: string;
  /** `recipient_devices.token_id`. */
  tokenId: string;
}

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

/** 등록 교환이 토큰을 만들 때와 시험이 씁니다. 토큰 값은 저장소와 로그에 남기지 않습니다. */
export function signRecipientDeviceToken(claims: RecipientDeviceTokenClaims, secret: string): string {
  const input = `${encode(HEADER)}.${encode({ sub: claims.recipientDeviceId, jti: claims.tokenId, typ: RECIPIENT_DEVICE_TOKEN_TYP })}`;
  return `${input}.${sign(input, secret).toString("base64url")}`;
}

/** 서명이 맞는 대상자 폰 토큰의 내용. 다른 종류의 토큰이거나 서명이 틀리면 null. `secret`이 없으면 모두 거부합니다. */
export function verifyRecipientDeviceToken(token: string, secret: string | undefined): RecipientDeviceTokenClaims | null {
  if (!secret) {
    return null;
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
  if (decodeJson(headerPart)?.alg !== HEADER.alg) {
    return null;
  }
  const expected = sign(`${headerPart}.${payloadPart}`, secret);
  const actual = Buffer.from(signaturePart, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return null;
  }
  const payload = decodeJson(payloadPart);
  if (payload?.typ !== RECIPIENT_DEVICE_TOKEN_TYP || typeof payload.sub !== "string" || typeof payload.jti !== "string") {
    return null;
  }
  return { recipientDeviceId: payload.sub, tokenId: payload.jti };
}

import { createHmac, timingSafeEqual } from "node:crypto";

// 기기 토큰 풀기 (중간발표 임시 형식).
// 기기 토큰의 형식은 명세에 없습니다. 발급(#96)과 폐기(#94)가 들어오기 전이라, 사용자 접근 토큰(F-AUTH-04, 부록 B 237번)과
// 같은 JWT(HS256, 키 `AUTH_JWT_SECRET`)로 두고 `typ`을 `DEVICE`로 가립니다. 내용은 `sub`(기기 ID)와 `jti`(`devices.token_id`)입니다.
// 기기 토큰은 관리자가 폐기할 때까지 쓰므로(F-DEV-05) 만료(`exp`)를 두지 않습니다. #94·#96이 형식을 정하면 이 파일만 바꿉니다.

export interface DeviceTokenClaims {
  deviceId: string;
  /** `devices.token_id`. 폐기 확인에 씁니다. */
  tokenId: string;
}

/** 토큰을 풀어 내용을 돌려줍니다. 서명이 틀리거나 기기 토큰이 아니면 null. */
export type DeviceTokenVerifier = (token: string) => DeviceTokenClaims | null;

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

/** 시드(#89·#92)와 시험이 기기 토큰을 만들 때 씁니다. 토큰 값은 저장소와 로그에 남기지 않습니다. */
export function signDeviceToken(claims: DeviceTokenClaims, secret: string): string {
  const input = `${encode(HEADER)}.${encode({ sub: claims.deviceId, jti: claims.tokenId, typ: "DEVICE" })}`;
  return `${input}.${sign(input, secret).toString("base64url")}`;
}

/** `secret`이 없으면 모든 토큰을 거부합니다(기동은 막지 않음). */
export function createDeviceTokenVerifier(secret: string | undefined): DeviceTokenVerifier {
  return (token) => {
    if (!secret) {
      return null;
    }
    const parts = token.split(".");
    if (parts.length !== 3) {
      return null;
    }
    const [headerPart, payloadPart, signaturePart] = parts as [string, string, string];
    const header = decodeJson(headerPart);
    if (header?.alg !== HEADER.alg) {
      return null;
    }
    const expected = sign(`${headerPart}.${payloadPart}`, secret);
    const actual = Buffer.from(signaturePart, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return null;
    }
    const payload = decodeJson(payloadPart);
    if (payload?.typ !== "DEVICE" || typeof payload.sub !== "string" || typeof payload.jti !== "string") {
      return null;
    }
    return { deviceId: payload.sub, tokenId: payload.jti };
  };
}

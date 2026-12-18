import { createHmac } from "node:crypto";
import { SimulatorError } from "./errors.js";

// 시뮬레이터가 쓰는 기기 토큰 (중간발표 임시 형식).
// 서버의 기기 토큰 검사(`backend/api/src/devices/device-token.ts`)와 같은 JWT(HS256)입니다. 내용은 `sub`(기기 ID), `jti`(`devices.token_id`), `typ`(`DEVICE`)이고
// 만료는 없습니다. 형식은 발급(#96)이 정하면 바뀝니다. 서버 쪽 검사와 맞는지는 `backend/api/src/seed/simulator-compat.test.ts`가 확인합니다.
//
// 토큰 값은 저장소·출력·로그에 남기지 않습니다. 이 파일의 어떤 함수도 토큰이나 서명 키를 오류 문장에 넣지 않습니다.

export interface DeviceTokenClaims {
  deviceId: string;
  tokenId: string;
}

const HEADER = { alg: "HS256", typ: "JWT" } as const;
const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** 로컬 전용: 서명 키로 기기 토큰을 만듭니다. */
export function signDeviceToken(claims: DeviceTokenClaims, secret: string): string {
  const input = `${encode(HEADER)}.${encode({ sub: claims.deviceId, jti: claims.tokenId, typ: "DEVICE" })}`;
  return `${input}.${createHmac("sha256", secret).update(input).digest().toString("base64url")}`;
}

/** 이 주소가 이 컴퓨터를 가리키는지. 로컬 서명은 이런 주소에만 허용합니다. */
export function isLoopbackUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "localhost" || host.endsWith(".localhost") || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

export type TokenSource = "ARGUMENT" | "ENVIRONMENT" | "LOCAL_SIGNED";

export interface ResolvedToken {
  token: string;
  source: TokenSource;
}

export class TokenError extends SimulatorError {}

export interface ResolveTokenInput {
  /** 명령 인자 `--token` */
  tokenArgument?: string | undefined;
  /** 환경변수 `DEVICE_TOKEN` */
  tokenEnvironment?: string | undefined;
  /** 로컬 서명에 쓰는 키(`AUTH_JWT_SECRET`) */
  secret?: string | undefined;
  apiUrl: string;
  deviceId: string;
  tokenId: string;
}

/**
 * 기기 토큰을 정합니다. 순서: 명령 인자 → 환경변수 → 로컬 서명.
 * 로컬 서명은 접속 주소가 이 컴퓨터(localhost)일 때만 합니다. 운영 서버 같은 다른 주소에는 서명하지 않고, 토큰을 직접 받아야 합니다.
 */
export function resolveDeviceToken(input: ResolveTokenInput): ResolvedToken {
  if (input.tokenArgument) {
    return { token: input.tokenArgument, source: "ARGUMENT" };
  }
  if (input.tokenEnvironment) {
    return { token: input.tokenEnvironment, source: "ENVIRONMENT" };
  }
  if (!isLoopbackUrl(input.apiUrl)) {
    throw new TokenError("이 주소에는 토큰을 직접 만들지 않습니다. --token 또는 환경변수 DEVICE_TOKEN으로 기기 토큰을 넘겨 주세요.");
  }
  if (!input.secret) {
    throw new TokenError("로컬 토큰을 만들 서명 키(AUTH_JWT_SECRET)가 없습니다. infra/local/.env.example을 읽도록 두거나 --token·DEVICE_TOKEN으로 토큰을 넘겨 주세요.");
  }
  return { token: signDeviceToken({ deviceId: input.deviceId, tokenId: input.tokenId }, input.secret), source: "LOCAL_SIGNED" };
}

// ── 대상자 폰 토큰 (이슈 #170, 서버 `backend/api/src/recipient-devices/recipient-device-token.ts`) ──
// 같은 JWT(HS256)이고 `typ`만 `RECIPIENT_DEVICE`입니다. 내용은 `sub`(`recipient_devices.id`)와 `jti`(`recipient_devices.token_id`)뿐이고 만료는 없습니다.
// 서버 쪽 확인과 맞는지는 `backend/api/src/seed/simulator-compat.test.ts`가 확인합니다.

export interface RecipientPhoneTokenClaims {
  recipientDeviceId: string;
  tokenId: string;
}

/** 로컬 전용: 서명 키로 대상자 폰 토큰을 만듭니다. */
export function signRecipientPhoneToken(claims: RecipientPhoneTokenClaims, secret: string): string {
  const input = `${encode(HEADER)}.${encode({ sub: claims.recipientDeviceId, jti: claims.tokenId, typ: "RECIPIENT_DEVICE" })}`;
  return `${input}.${createHmac("sha256", secret).update(input).digest().toString("base64url")}`;
}

export interface ResolvePhoneTokenInput {
  /** 명령 인자 `--token` */
  tokenArgument?: string | undefined;
  /** 환경변수 `RECIPIENT_PHONE_TOKEN` */
  tokenEnvironment?: string | undefined;
  secret?: string | undefined;
  apiUrl: string;
  recipientDeviceId: string;
  tokenId: string;
}

/** 대상자 폰 토큰을 정합니다. 순서와 로컬 서명 조건은 `resolveDeviceToken`과 같습니다. 토큰·서명 키는 오류 문장에 넣지 않습니다. */
export function resolveRecipientPhoneToken(input: ResolvePhoneTokenInput): ResolvedToken {
  if (input.tokenArgument) {
    return { token: input.tokenArgument, source: "ARGUMENT" };
  }
  if (input.tokenEnvironment) {
    return { token: input.tokenEnvironment, source: "ENVIRONMENT" };
  }
  if (!isLoopbackUrl(input.apiUrl)) {
    throw new TokenError("이 주소에는 토큰을 직접 만들지 않습니다. --token 또는 환경변수 RECIPIENT_PHONE_TOKEN으로 대상자 폰 토큰을 넘겨 주세요.");
  }
  if (!input.secret) {
    throw new TokenError("로컬 토큰을 만들 서명 키(AUTH_JWT_SECRET)가 없습니다. infra/local/.env.example을 읽도록 두거나 --token·RECIPIENT_PHONE_TOKEN으로 토큰을 넘겨 주세요.");
  }
  return { token: signRecipientPhoneToken({ recipientDeviceId: input.recipientDeviceId, tokenId: input.tokenId }, input.secret), source: "LOCAL_SIGNED" };
}

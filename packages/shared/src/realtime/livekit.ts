import { createHash, createHmac, timingSafeEqual } from "node:crypto";

// LiveKit 연동 (명세 03 F-LIVE-01·F-LIVE-03·F-LIVE-05, 인프라 3.20.4, 이슈 #182).
// SDK를 들이지 않고, LiveKit이 쓰는 HS256 JWT(접근 토큰·webhook 서명)와 방 닫기(Twirp `RoomService/DeleteRoom`)만 직접 만듭니다.
// - 시청 토큰: 구독만(`canSubscribe`), 송출·데이터 송신 불가. 유효시간은 열람의 남은 시간 이하입니다.
// - 방 닫기: 토큰 만료만으로는 이미 붙은 연결이 끊기지 않아, 만료·사건 종료 때 방을 지웁니다.
// - webhook: `Authorization` 헤더의 JWT를 API 시크릿으로 검증하고, 그 안의 `sha256`이 본문의 SHA-256(base64)과 같은지 봅니다.
// 키·시크릿·토큰은 로그에 남기지 않습니다.

export interface LiveKitConfig {
  /** 서버가 LiveKit API를 부르는 주소(예: `ws://livekit:7880`). `ws`·`wss`는 `http`·`https`로 바꿔 부릅니다. */
  url: string;
  /** 앱이 시청할 때 붙는 주소. 없으면 `url`과 같습니다. */
  publicUrl: string;
  apiKey: string;
  apiSecret: string;
}

/** LiveKit 접근 토큰의 `video` 권한(필요한 것만). */
export interface LiveKitVideoGrant {
  room?: string;
  roomJoin?: boolean;
  roomCreate?: boolean;
  canPublish?: boolean;
  canSubscribe?: boolean;
  canPublishData?: boolean;
}

/**
 * 환경변수 `LIVEKIT_URL`·`LIVEKIT_API_KEY`·`LIVEKIT_API_SECRET`(셋 다 있어야 켜짐)과 선택 `LIVEKIT_PUBLIC_URL`을 읽습니다.
 * 하나라도 없으면 `null`이고, 이때 영상 기능은 꺼진 것으로 봅니다(열람 토큰의 `video`가 `null`).
 */
export function liveKitConfigFromEnv(env: NodeJS.ProcessEnv = process.env): LiveKitConfig | null {
  const url = env.LIVEKIT_URL?.trim();
  const apiKey = env.LIVEKIT_API_KEY?.trim();
  const apiSecret = env.LIVEKIT_API_SECRET?.trim();
  if (!url || !apiKey || !apiSecret) {
    return null;
  }
  return { url, publicUrl: env.LIVEKIT_PUBLIC_URL?.trim() || url, apiKey, apiSecret };
}

const b64url = (value: Buffer | string): string => Buffer.from(value).toString("base64url");
const HEADER = b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));

function sign(secret: string, input: string): string {
  return createHmac("sha256", secret).update(input).digest("base64url");
}

/** LiveKit 접근 토큰(HS256). `identity`는 방 안의 참가자 이름이고 webhook에 그대로 돌아옵니다. */
export function signLiveKitToken(
  config: Pick<LiveKitConfig, "apiKey" | "apiSecret">,
  input: { identity: string; ttlSec: number; grant: LiveKitVideoGrant; nowSec: number },
): string {
  if (!Number.isInteger(input.ttlSec) || input.ttlSec <= 0) {
    throw new Error("LiveKit 토큰 유효시간은 1초 이상이어야 합니다");
  }
  const payload = {
    iss: config.apiKey,
    sub: input.identity,
    jti: input.identity,
    nbf: input.nowSec,
    exp: input.nowSec + input.ttlSec,
    video: input.grant,
  };
  const body = `${HEADER}.${b64url(JSON.stringify(payload))}`;
  return `${body}.${sign(config.apiSecret, body)}`;
}

/** HS256 JWT를 검증하고 내용을 돌려줍니다. 서명·발급자(API 키)·시각이 틀리면 `null`. */
export function verifyLiveKitJwt(config: Pick<LiveKitConfig, "apiKey" | "apiSecret">, token: string, nowSec: number): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const [header, payload, signature] = parts as [string, string, string];
  const expected = Buffer.from(sign(config.apiSecret, `${header}.${payload}`));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }
  try {
    const head = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as { alg?: unknown };
    if (head.alg !== "HS256") {
      return null;
    }
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    if (claims.iss !== config.apiKey) {
      return null;
    }
    // 시계 차이를 10초까지 봐 줍니다.
    if (typeof claims.exp === "number" && claims.exp + 10 < nowSec) {
      return null;
    }
    if (typeof claims.nbf === "number" && claims.nbf - 10 > nowSec) {
      return null;
    }
    return claims;
  } catch {
    return null;
  }
}

/**
 * LiveKit webhook 서명 검증. `Authorization` 헤더(앞의 `Bearer `는 있어도 없어도 됨)가 API 시크릿으로 서명한 JWT이고,
 * 그 `sha256`이 받은 본문 그대로의 SHA-256(base64)과 같아야 합니다. 본문은 파싱하기 전의 바이트로 봅니다.
 */
export function verifyLiveKitWebhook(config: Pick<LiveKitConfig, "apiKey" | "apiSecret">, rawBody: string | Buffer, authorization: string | undefined, nowSec: number): boolean {
  if (!authorization) {
    return false;
  }
  const token = authorization.replace(/^Bearer\s+/i, "").trim();
  const claims = verifyLiveKitJwt(config, token, nowSec);
  if (!claims || typeof claims.sha256 !== "string") {
    return false;
  }
  const digest = Buffer.from(createHash("sha256").update(rawBody).digest("base64"));
  const claimed = Buffer.from(claims.sha256);
  return digest.length === claimed.length && timingSafeEqual(digest, claimed);
}

export interface LiveKitRoomService {
  /**
   * 방을 지웁니다. 붙어 있던 송출·시청 연결이 모두 끊깁니다. 없는 방이면 성공으로 봅니다.
   * 미디어 서버가 떠 있지 않아 연결이 거부돼도(`ECONNREFUSED`) 닫을 방이 없는 것이라 성공으로 봅니다(F-LIVE-03 5번, #1144).
   * 그 밖의 실패(시간 초과, 주소 찾기 실패, 4xx·5xx)는 던집니다.
   */
  deleteRoom(roomName: string): Promise<void>;
}

export class LiveKitRequestError extends Error {
  constructor(readonly status: number) {
    super(`LiveKit 요청 실패(${status})`);
    this.name = "LiveKitRequestError";
  }
}

/** 방 이름. 사건 1건에 방 1개입니다(F-LIVE-03 3번). */
export const liveRoomNameOf = (incidentId: string): string => `incident-${incidentId}`;

/** 방 지우기 요청의 제한 시간(ms). 명세에 값이 없어 상수로 둡니다. 미디어 서버가 느려도 종료 후처리가 오래 막히지 않게 합니다. */
export const LIVEKIT_REQUEST_TIMEOUT_MS = 5_000;

/** `fetch`가 연결 거부로 실패했는지. Node는 `TypeError("fetch failed")`를 던지고 까닭을 `cause.code`에 둡니다. */
function isConnectionRefused(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ECONNREFUSED";
}

export function createLiveKitRoomService(config: LiveKitConfig, options: { fetch?: typeof fetch; nowSec?: () => number } = {}): LiveKitRoomService {
  const doFetch = options.fetch ?? fetch;
  const nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
  const base = config.url.replace(/^ws(s?):\/\//, "http$1://").replace(/\/+$/, "");

  return {
    async deleteRoom(roomName) {
      // 방 지우기는 `roomCreate` 권한이 필요합니다. 이 요청 한 번에만 쓰는 짧은 토큰입니다.
      const token = signLiveKitToken(config, { identity: "carenote-api", ttlSec: 60, grant: { roomCreate: true, room: roomName }, nowSec: nowSec() });
      let response: Response;
      try {
        response = await doFetch(`${base}/twirp/livekit.RoomService/DeleteRoom`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ room: roomName }),
          signal: AbortSignal.timeout(LIVEKIT_REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        // 영상을 쓰지 않을 때는 미디어 서버를 0대로 둡니다. 받는 서버가 없으면 지울 방도 없습니다.
        if (isConnectionRefused(error)) {
          return;
        }
        throw error;
      }
      if (response.ok || response.status === 404) {
        return;
      }
      throw new LiveKitRequestError(response.status);
    },
  };
}

import { FcmNotificationData } from "@ai-care/contracts";
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { pushTokens, recipientDevices } from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import type { PushResult, PushSender } from "../push/fake-push.js";
import type { OutboxDatabase } from "../queue/outbox.js";
import type { DispatchRequest, DispatchResult, NotificationDispatcher } from "./dispatcher.js";

// FCM 발송기 (명세 F-NTF-02, 이슈 #98 "중간발표 범위"). `NotificationDispatcher`를 맞춰 워커의 `PUSH_SEND`가 부릅니다.
// - FCM HTTP v1(`messages:send`)을 직접 부릅니다. 인증은 `google-auth-library`가 `GOOGLE_APPLICATION_CREDENTIALS`의 키 파일로 합니다.
//   고른 이유: 필요한 일이 "데이터 메시지 보내기" 하나이고, 호출마다 제한시간(`alert.fcm_timeout_sec`)을 `AbortSignal`로 걸어야 하며,
//   firebase-admin 공식 문서에는 호출별 제한시간 설정이 없습니다(PR 본문 참고).
// - 긴급 채널: 데이터 메시지 하나, 우선순위 high, `android.ttl` = `alert.push_ttl_sec`. `collapse_key`와 `notification` 블록은 쓰지 않습니다.
//   알림 태그(사건 ID)는 데이터 메시지에는 FCM이 붙일 자리가 없어 `incidentId` 데이터로 싣고 앱이 알림을 띄울 때 태그로 씁니다(#125).
// - 일반 채널: 우선순위 normal, `android.ttl`은 두지 않습니다(G-89).
// - 데이터: `notificationId`·`type`·`channel`·`incidentId`·`ackToken`, 일반 채널은 눌렀을 때 열 대상(`reportId`·`visitLogId`·`recipientId`)도 싣습니다.
//   긴급 푸시의 `recipientId`는 보안 확인 전이라 싣지 않습니다(06장 6). 이름·주소·`title`·`body`도 싣지 않습니다.
// - 토큰 값·`ackToken` 값은 로그·오류 코드에 넣지 않습니다.

export interface FcmMessage {
  token: string;
  /** 값은 모두 문자열입니다(FCM 데이터 메시지). */
  data: Record<string, string>;
  /** `ttl`은 "60s" 꼴. 일반 채널은 없음(FCM 기본값) */
  android: { priority: "HIGH" | "NORMAL"; ttl?: string };
}

/** `FCM_TIMEOUT` 같은 대문자 코드만 씁니다. `UNREGISTERED`는 그 토큰이 더는 쓸 수 없다는 응답입니다. */
export type FcmFailureCode = "UNREGISTERED" | "FCM_TIMEOUT" | "FCM_AUTH_ERROR" | "FCM_REJECTED" | "FCM_UNAVAILABLE" | "FCM_ERROR";
export type FcmSendOutcome = { ok: true } | { ok: false; code: FcmFailureCode };

/** 유효한 푸시 토큰이 없을 때의 실패 사유(`notifications.fail_reason`). 이미 쓰는 FCM 코드를 그대로 씁니다(#562). */
export const NO_TOKEN_FAILURE: FcmFailureCode = "UNREGISTERED";

export interface FcmClient {
  /** 던지지 않습니다. 실패는 코드로 돌려줍니다. */
  send(message: FcmMessage, options: { timeoutMs: number }): Promise<FcmSendOutcome>;
}

/** 푸시 토큰의 주인: 사용자 또는 대상자 폰(#169·#170). `push_tokens`는 둘 중 하나만 가집니다. */
export type PushTokenOwner = { userId: string } | { recipientDeviceId: string };

export interface FcmTokenStore {
  /** 대상자 폰은 연결을 끊지 않은 폰의 토큰만 돌려줍니다(끊은 폰에는 보내지 않음). */
  listTokens(owner: PushTokenOwner): Promise<string[]>;
  /** 그 주인의 토큰만 지웁니다(다른 주인이 같은 토큰 값을 가졌어도 건드리지 않음). */
  deleteToken(owner: PushTokenOwner, token: string): Promise<void>;
}

const ownerCondition = (owner: PushTokenOwner) => ("userId" in owner ? eq(pushTokens.userId, owner.userId) : eq(pushTokens.recipientDeviceId, owner.recipientDeviceId));

export function createDbFcmTokenStore(db: Pick<OutboxDatabase, "select" | "delete">): FcmTokenStore {
  return {
    async listTokens(owner) {
      if ("userId" in owner) {
        const rows = await db.select({ fcmToken: pushTokens.fcmToken }).from(pushTokens).where(ownerCondition(owner));
        return rows.map((row) => row.fcmToken);
      }
      const rows = await db
        .select({ fcmToken: pushTokens.fcmToken })
        .from(pushTokens)
        .innerJoin(recipientDevices, eq(recipientDevices.id, pushTokens.recipientDeviceId))
        .where(and(ownerCondition(owner), isNull(recipientDevices.revokedAt)));
      return rows.map((row) => row.fcmToken);
    },
    async deleteToken(owner, token) {
      await db.delete(pushTokens).where(and(ownerCondition(owner), eq(pushTokens.fcmToken, token)));
    },
  };
}

export interface FcmDispatcherDeps {
  tokens: FcmTokenStore;
  client: FcmClient;
  /** `fcmTimeoutSec` = `alert.fcm_timeout_sec`, `pushTtlSec` = `alert.push_ttl_sec` */
  config: { fcmTimeoutSec: number; pushTtlSec: number };
  logger: Logger;
  now?: () => Date;
}

export function buildFcmData(request: DispatchRequest): Record<string, string> {
  const data: Record<string, string> = {
    notificationId: request.notificationId,
    type: request.type,
    channel: request.channel,
    ...(request.incidentId !== null ? { incidentId: request.incidentId } : {}),
    ...(request.ackToken !== null ? { ackToken: request.ackToken } : {}),
  };
  if (request.channel === "GENERAL") {
    for (const key of ["reportId", "visitLogId", "recipientId"] as const) {
      const value = request[key];
      if (value) {
        data[key] = value;
      }
    }
  }
  // 계약(`FcmNotificationData`)에 맞는지 확인합니다. 어긋나면 던져서 발송 실패로 보게 합니다.
  FcmNotificationData.parse(data);
  return data;
}

export function createFcmDispatcher(deps: FcmDispatcherDeps): NotificationDispatcher {
  const { tokens, client, logger } = deps;
  const now = deps.now ?? (() => new Date());
  return {
    async dispatch(request): Promise<DispatchResult> {
      const fields = {
        notificationId: request.notificationId,
        channel: request.channel,
        ...(request.incidentId !== null ? { incidentId: request.incidentId } : {}),
        traceId: request.traceId,
      };
      // 받는 사람은 사용자 또는 대상자 폰(`SELF_CHECK`·`DEVICE_OFFLINE` 등, #170)입니다. 둘 다 없으면 보낼 곳이 없습니다.
      const owner: PushTokenOwner | null =
        request.userId !== null ? { userId: request.userId } : request.recipientDeviceId ? { recipientDeviceId: request.recipientDeviceId } : null;
      if (owner === null) {
        return { ok: true, acceptedAt: now() };
      }
      let list: string[];
      let data: Record<string, string>;
      try {
        list = await tokens.listTokens(owner);
        data = buildFcmData(request);
      } catch {
        logger.warn("FCM 발송 준비 실패", { ...fields, reason: "FCM_ERROR" });
        return { ok: false, error: "FCM_ERROR" };
      }
      if (list.length === 0) {
        // 등록된 푸시 토큰이 없으면 실패입니다(명세 F-ESC-04 2번, 부록 B 308번). 다른 실패와 같은 간격으로 다시 시도한 뒤 DLQ로 가고,
        // 체인 단계 알림이면 DLQ 처리기가 2차 전이·119 보류 재확인 앞당김·전원 실패 판단을 이어 갑니다.
        // 사유 코드는 새로 만들지 않고, FCM이 "그 토큰으로는 받을 수 없음"에 쓰는 `UNREGISTERED`를 씁니다(#562).
        // 보호자·일반 알림은 토큰이 없으면 만들 때 `PUSH_SEND`를 만들지 않으므로(F-NTF-02) 여기 오는 것은 그사이 토큰이 지워진 경우뿐입니다.
        // 실시간 알림은 묶음 발송기가 이미 냈습니다.
        logger.info("푸시 토큰이 없어 FCM으로 보내지 못함, 발송 실패로 처리", { ...fields, reason: NO_TOKEN_FAILURE });
        return { ok: false, error: NO_TOKEN_FAILURE };
      }
      const android: FcmMessage["android"] = request.channel === "EMERGENCY" ? { priority: "HIGH", ttl: `${deps.config.pushTtlSec}s` } : { priority: "NORMAL" };
      // 바깥 처리기가 정한 마감(`deadlineAtMs`)까지 남은 시간만 씁니다. 안쪽이 먼저 끝나야 `fail_reason`이 `FCM_TIMEOUT`으로 남습니다.
      const configuredMs = deps.config.fcmTimeoutSec * 1000;
      const timeoutMs = request.deadlineAtMs === undefined ? configuredMs : Math.max(1, Math.min(configuredMs, request.deadlineAtMs - Date.now()));

      const outcomes = await Promise.all(
        list.map(async (token): Promise<FcmSendOutcome> => {
          try {
            return await client.send({ token, data, android }, { timeoutMs });
          } catch {
            return { ok: false, code: "FCM_ERROR" };
          }
        }),
      );

      const invalid = list.filter((_, index) => {
        const outcome = outcomes[index]!;
        return !outcome.ok && outcome.code === "UNREGISTERED";
      });
      for (const token of invalid) {
        try {
          await tokens.deleteToken(owner, token);
        } catch {
          logger.warn("무효 푸시 토큰을 지우지 못함", fields);
        }
      }

      const accepted = outcomes.filter((outcome) => outcome.ok).length;
      const failedCodes = outcomes.flatMap((outcome) => (outcome.ok ? [] : [outcome.code]));
      logger.info("FCM 발송 결과", { ...fields, tokenCount: list.length, accepted, failed: failedCodes.length, invalidRemoved: invalid.length });
      if (accepted > 0) {
        return { ok: true, acceptedAt: now() };
      }
      // 모두 실패: 일시 오류가 있으면 그 코드를 돌려줍니다. 전부 무효 토큰이면 지운 뒤 "토큰 없음"과 같게 실패입니다(유효한 토큰이 없음, 부록 B 308번).
      const transient = failedCodes.find((code) => code !== "UNREGISTERED");
      return { ok: false, error: transient ?? NO_TOKEN_FAILURE };
    },
  };
}

/**
 * 묶음 발송기: 실시간 알림(기록 발송기)을 먼저 내고, 이어서 FCM으로 보냅니다.
 * 실시간 알림이 실패하면 그 실패를 돌려주고, 성공이면 FCM의 결과가 최종 결과입니다(FCM이 모두 실패하면 실패 → #85의 재시도 순서).
 * FCM이 느리거나 실패해도 실시간 알림은 이미 나간 뒤입니다.
 */
export function createCombinedDispatcher(first: NotificationDispatcher, second: NotificationDispatcher): NotificationDispatcher {
  return {
    async dispatch(request) {
      const realtime = await first.dispatch(request);
      if (!realtime.ok) {
        return realtime;
      }
      return second.dispatch(request);
    },
  };
}

/**
 * 감지 폰에 지시 확인 신호(`command`)를 보내는 발송기(F-NTF-02, 06장 6). 내용·토큰은 싣지 않고, 감지 앱이 API로 받아 옵니다.
 * 토큰이 없는 기기는 부르는 쪽이 보내지 않고 로그만 남깁니다.
 */
export function createFcmDevicePush(deps: { client: FcmClient; fcmTimeoutSec: number }): PushSender {
  return {
    async send(message): Promise<PushResult> {
      try {
        const outcome = await deps.client.send({ token: message.token, data: message.data, android: { priority: "HIGH" } }, { timeoutMs: deps.fcmTimeoutSec * 1000 });
        return outcome.ok ? { ok: true, messageId: `fcm-${randomUUID()}` } : { ok: false, error: outcome.code };
      } catch {
        return { ok: false, error: "FCM_ERROR" };
      }
    },
  };
}

// ---- 실제 FCM HTTP v1 클라이언트 ----

export interface FcmHttpClientDeps {
  /** OAuth 접근 토큰. 기본은 `google-auth-library`(키 파일 경로 `GOOGLE_APPLICATION_CREDENTIALS`) */
  getAccessToken: () => Promise<string>;
  getProjectId: () => Promise<string>;
  fetchFn?: typeof fetch;
  logger?: Pick<Logger, "warn">;
}

class TimeoutError extends Error {}

function withTimeout<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new TimeoutError());
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

interface FcmErrorBody {
  error?: { status?: string; details?: Array<{ errorCode?: string }> };
}

export function createFcmHttpClient(deps: FcmHttpClientDeps): FcmClient {
  const fetchFn = deps.fetchFn ?? fetch;
  return {
    async send(message, options): Promise<FcmSendOutcome> {
      const signal = AbortSignal.timeout(options.timeoutMs);
      try {
        const [accessToken, projectId] = await withTimeout(Promise.all([deps.getAccessToken(), deps.getProjectId()]), signal);
        const response = await fetchFn(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/messages:send`, {
          method: "POST",
          headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json; charset=UTF-8" },
          body: JSON.stringify({ message }),
          signal,
        });
        if (response.ok) {
          // 본문은 쓰지 않으므로 닫아 연결을 돌려줍니다(기다리지 않음).
          void response.body?.cancel().catch(() => undefined);
          return { ok: true };
        }
        let body: FcmErrorBody = {};
        try {
          body = (await withTimeout(response.json() as Promise<FcmErrorBody>, signal)) ?? {};
        } catch (error) {
          if (error instanceof TimeoutError) {
            throw error;
          }
          // 본문이 없거나 JSON이 아니면 상태 코드로만 판단합니다.
        }
        const errorCode = body.error?.details?.find((detail) => typeof detail.errorCode === "string")?.errorCode;
        if (errorCode === "UNREGISTERED") {
          return { ok: false, code: "UNREGISTERED" };
        }
        if (response.status === 401 || response.status === 403) {
          return { ok: false, code: "FCM_AUTH_ERROR" };
        }
        if (response.status === 429 || response.status >= 500) {
          return { ok: false, code: "FCM_UNAVAILABLE" };
        }
        return { ok: false, code: "FCM_REJECTED" };
      } catch (error) {
        if (error instanceof TimeoutError || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))) {
          return { ok: false, code: "FCM_TIMEOUT" };
        }
        // 오류 메시지에 토큰·주소가 섞일 수 있어 남기지 않습니다.
        deps.logger?.warn("FCM 호출 실패", { reason: "FCM_ERROR" });
        return { ok: false, code: "FCM_ERROR" };
      }
    },
  };
}

/** `google-auth-library`로 접근 토큰·프로젝트 ID를 얻습니다. 키 파일은 `GOOGLE_APPLICATION_CREDENTIALS`가 가리키는 경로에서 라이브러리가 읽습니다. */
export async function createGoogleFcmClient(deps: { fetchFn?: typeof fetch; logger?: Pick<Logger, "warn"> } = {}): Promise<FcmClient> {
  const { GoogleAuth } = await import("google-auth-library");
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/firebase.messaging"] });
  return createFcmHttpClient({
    getAccessToken: async () => {
      const token = await auth.getAccessToken();
      if (!token) {
        throw new Error("no access token");
      }
      return token;
    },
    getProjectId: () => auth.getProjectId(),
    ...deps,
  });
}

/**
 * 시작할 때 키를 한 번 실제로 써 봅니다(접근 토큰·프로젝트 ID). 깨졌거나 폐기된 키, 읽을 수 없는 파일이면 첫 낙상 때가 아니라 지금 드러납니다.
 * 실패하면 키 이름·오류 코드만 경고하고 null을 돌려줍니다(호출한 쪽이 기록 발송기로 동작). 키 내용·경로·오류 문장은 남기지 않습니다.
 */
export async function verifyFcmCredentials(
  deps: { getAccessToken: () => Promise<string>; getProjectId: () => Promise<string>; logger: Pick<Logger, "warn"> },
  timeoutMs = 10_000,
): Promise<boolean> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    await withTimeout(Promise.all([deps.getAccessToken(), deps.getProjectId()]), signal);
    return true;
  } catch (error) {
    let reason = "FCM_AUTH_ERROR";
    if (error instanceof TimeoutError) {
      reason = "FCM_TIMEOUT";
    } else if (error instanceof Error) {
      const code = (error as { code?: unknown }).code;
      if ((typeof code === "string" || typeof code === "number") && /^[A-Za-z0-9_.-]{1,40}$/.test(String(code))) {
        reason = `FCM_AUTH_ERROR:${String(code)}`;
      }
    }
    deps.logger.warn("FCM 키를 시작할 때 확인하지 못해 FCM 없이 기록 발송기로 동작합니다(WebSocket 알림만 나감)", { key: "GOOGLE_APPLICATION_CREDENTIALS", reason });
    return false;
  }
}

/** `createGoogleFcmClient`에 시작 확인을 더한 것. 확인에 실패하면 null입니다. */
export async function createVerifiedGoogleFcmClient(deps: { fetchFn?: typeof fetch; logger: Pick<Logger, "warn"> }): Promise<FcmClient | null> {
  const { GoogleAuth } = await import("google-auth-library");
  const auth = new GoogleAuth({ scopes: ["https://www.googleapis.com/auth/firebase.messaging"] });
  const getAccessToken = async () => {
    const token = await auth.getAccessToken();
    if (!token) {
      throw new Error("no access token");
    }
    return token;
  };
  const getProjectId = () => auth.getProjectId();
  if (!(await verifyFcmCredentials({ getAccessToken, getProjectId, logger: deps.logger }))) {
    return null;
  }
  return createFcmHttpClient({ getAccessToken, getProjectId, ...deps });
}

import type { Logger, PushSender } from "@ai-care/shared";
import { createFcmDevicePush, createVerifiedGoogleFcmClient, resolvePushProvider, type FcmClient } from "@ai-care/shared/notification";

// 감지 폰 푸시(FCM 데이터 메시지 `command`, 명세 06장 6, F-DET-07, 이슈 #1004).
// WebSocket이 끊긴 감지 폰에 사건 모드 시작을 알릴 때 `incident-mode.service.ts`가 부릅니다.
// - `PUSH_PROVIDER=fcm`이고 키 파일이 있고 시작 확인을 통과하면, 워커와 같은 발송기(`createFcmDevicePush`)로 보냅니다.
// - 아니면(로컬·시험·키 없음) 보내지 않습니다. 실패 코드 `DEVICE_FCM_NOT_CONNECTED`로 돌려주어 부르는 쪽이 지금처럼 경고 로그만 남깁니다.
// 토큰·키 경로는 로그에 남기지 않습니다.

/** FCM이 꺼져 있을 때의 실패 코드. 부르는 쪽 로그의 `reason`으로만 남습니다. */
export const DEVICE_FCM_NOT_CONNECTED = "DEVICE_FCM_NOT_CONNECTED";

const notSent: PushSender = { send: async () => ({ ok: false, error: DEVICE_FCM_NOT_CONNECTED }) };

export interface DevicePushDeps {
  env: { PUSH_PROVIDER?: string | undefined; GOOGLE_APPLICATION_CREDENTIALS?: string | undefined };
  logger: Pick<Logger, "warn" | "info">;
  /** `alert.fcm_timeout_sec` */
  fcmTimeoutSec: number;
  /** 시험용. 기본은 키 파일 확인 */
  fileExists?: (path: string) => boolean;
  /** 시험용. 기본은 Google 키로 시작 확인까지 한 FCM HTTP v1 클라이언트(실패하면 null) */
  createClient?: (logger: Pick<Logger, "warn">) => Promise<FcmClient | null>;
}

export async function createDevicePushFromEnv(deps: DevicePushDeps): Promise<PushSender> {
  const { env, logger } = deps;
  if (resolvePushProvider(env, logger, ...(deps.fileExists ? [deps.fileExists] : [])) !== "fcm") {
    logger.info("FCM이 꺼져 있어 끊긴 감지 폰에 CHECK_STATE를 보내지 않고 기록만 남깁니다", { key: "PUSH_PROVIDER" });
    return notSent;
  }
  const client = await (deps.createClient ?? ((l) => createVerifiedGoogleFcmClient({ logger: l })))(logger);
  if (!client) {
    // 키 확인 실패는 `createVerifiedGoogleFcmClient`가 키 이름과 함께 이미 경고했습니다.
    return notSent;
  }
  return createFcmDevicePush({ client, fcmTimeoutSec: deps.fcmTimeoutSec });
}

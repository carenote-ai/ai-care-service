import { existsSync } from "node:fs";
import type { Logger } from "../logger.js";

/**
 * 푸시 발송기를 고릅니다(#98 중간발표). 워커의 알림 발송과 API의 감지 폰 푸시(#1004)가 같이 씁니다. `PUSH_PROVIDER=fcm`이고 키 파일이 있을 때만 `fcm`입니다.
 * `fcm`인데 `GOOGLE_APPLICATION_CREDENTIALS`가 없거나 그 파일이 없으면 키 이름만 경고하고 `console`(기록 발송기)로 동작합니다(#304와 같은 방식).
 * 경로·키 내용은 남기지 않습니다.
 */
export function resolvePushProvider(
  env: { PUSH_PROVIDER?: string | undefined; GOOGLE_APPLICATION_CREDENTIALS?: string | undefined },
  logger: Pick<Logger, "warn">,
  fileExists: (path: string) => boolean = existsSync,
): "fcm" | "console" {
  if (env.PUSH_PROVIDER !== "fcm") {
    // 모르는 값(예: `FCM`)은 조용히 꺼지면 리허설에서야 드러나므로 키 이름만 경고합니다(값은 남기지 않음).
    if (env.PUSH_PROVIDER !== undefined && !["", "console", "fake"].includes(env.PUSH_PROVIDER)) {
      logger.warn("PUSH_PROVIDER 값을 알 수 없어 FCM 없이 기록 발송기로 동작합니다(소문자 fcm만 FCM을 켭니다)", { key: "PUSH_PROVIDER" });
    }
    return "console";
  }
  const path = env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!path || !fileExists(path)) {
    logger.warn("FCM 키 파일을 찾을 수 없어 FCM 없이 기록 발송기로 동작합니다(WebSocket 알림만 나감)", { key: "GOOGLE_APPLICATION_CREDENTIALS" });
    return "console";
  }
  return "fcm";
}

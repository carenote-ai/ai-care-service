import type { Logger } from "@ai-care/shared";
import { z } from "zod";

// DB·SQS 접속 값(`DB_URL`, `SQS_*`)은 `startOutboxRuntime`이 직접 읽습니다. 여기서는 포트·로그 레벨과 실시간 알림용 `REDIS_URL`만 읽습니다.
const envSchema = z.object({
  WORKER_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  LOG_LEVEL: z.enum(["error", "warn", "info", "debug"]).default("info"),
  /** 사건 갱신 알림(`INCIDENT_UPDATED`)을 API 서버들에 퍼뜨리는 Redis(Valkey). 없으면 프로세스 안 메모리라 다른 프로그램에는 닿지 않습니다. */
  REDIS_URL: z.string().min(1).optional(),
  /** 푸시에 싣는 `ackToken`의 서명 키. API의 로그인 서명 키와 같은 값이어야 API가 토큰을 확인할 수 있습니다(#126). 없으면 토큰 없이 보냅니다. */
  AUTH_JWT_SECRET: z.string().min(1).optional(),
  /** `fcm`일 때만 FCM으로 보냅니다(#98). 비우거나 `console`·`fake`면 기록 발송기(WebSocket 알림)만 씁니다. */
  PUSH_PROVIDER: z.string().optional(),
  /** Firebase 서비스 계정 키 파일 경로(값이 아니라 경로). `google-auth-library`가 읽습니다. 키 내용을 환경변수에 넣지 않습니다. */
  GOOGLE_APPLICATION_CREDENTIALS: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

export function readEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const keys = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
    throw new Error(`환경변수를 확인해 주세요: ${keys.join(", ")}`);
  }
  return parsed.data;
}

/**
 * 시작할 때 `AUTH_JWT_SECRET`이 없으면 키 이름만 경고로 남깁니다(#304, API의 같은 경고와 같은 방식). 값은 남기지 않습니다.
 * 동작은 바꾸지 않습니다: 키가 없어도 워커는 켜지고 알림을 `ackToken` 없이 보냅니다.
 */
export function warnIfAckTokenSecretMissing(env: Pick<Env, "AUTH_JWT_SECRET">, logger: Pick<Logger, "warn">): void {
  if (!env.AUTH_JWT_SECRET) {
    logger.warn("토큰 서명 키가 없어 알림을 ackToken 없이 보냅니다(앱이 꺼진 상태의 도착 보고·로그인 전 긴급 띠가 동작하지 않음)", { key: "AUTH_JWT_SECRET" });
  }
}

/** 푸시 발송기 고르기는 API의 감지 폰 푸시(#1004)도 같이 쓰도록 `@ai-care/shared/notification`으로 옮겼습니다. */
export { resolvePushProvider } from "@ai-care/shared/notification";

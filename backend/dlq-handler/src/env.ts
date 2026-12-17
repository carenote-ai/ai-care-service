import { z } from "zod";

// 포트·로그 레벨과 주기 점검의 재확인 요청·실시간 알림용 `REDIS_URL`만 읽습니다(#107 할 일 5). 접속 값(`DB_URL`, `SQS_EMERGENCY_QUEUE_URL` 등)은 아웃박스 런타임(`outbox-runtime.ts`)이 직접 읽습니다.
// 큐 주소는 긴급 큐만 읽고, 보고서 큐 주소(`SQS_REPORT_QUEUE_URL`)는 읽지 않습니다(#395).
const envSchema = z.object({
  DLQ_HANDLER_PORT: z.coerce.number().int().min(1).max(65535).default(3002),
  LOG_LEVEL: z.enum(["error", "warn", "info", "debug"]).default("info"),
  REDIS_URL: z.string().min(1).optional(),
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
 * 주기 점검(#107)을 켤 수 있는가. `REDIS_URL`이 없으면 재확인 좌표를 읽지 못해 재확인이 "판정 불가"가 되고, 긴급 워커와 같은 사건을 먼저 잡으면 정상일 때도 119가 늦어집니다.
 * 그래서 없으면 점검을 켜지 않습니다(아웃박스 재발송과 DLQ 읽기는 그대로 켭니다). 개발·시험에서 점검을 보려면 Redis를 띄우고 `REDIS_URL`을 넣습니다.
 */
export function canRunSweep(env: Pick<Env, "REDIS_URL">): boolean {
  return env.REDIS_URL !== undefined;
}

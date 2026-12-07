import { z } from "zod";

// 접속 값(DB_URL, SQS_* 등)은 이 프로그램이 일을 시작하는 이슈에서 더합니다. 지금은 포트와 로그 레벨만 읽습니다.
const envSchema = z.object({
  DLQ_HANDLER_PORT: z.coerce.number().int().min(1).max(65535).default(3002),
  LOG_LEVEL: z.enum(["error", "warn", "info", "debug"]).default("info"),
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

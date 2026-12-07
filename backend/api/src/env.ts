import { z } from "zod";

// API가 읽는 환경변수. 여러 프로그램이 함께 쓰는 접속 값은 인프라의 이름(`DB_URL` 등)을 그대로 읽고,
// 이 프로그램만 쓰는 값에만 접두사를 붙입니다. (공통 규약 3-2, 명세 부록 B 234번)
// 설정 파일(config/detection.yaml) 로더는 #78이 만듭니다. 여기는 접속 값과 포트만 읽습니다.
const envSchema = z.object({
  DB_URL: z.string().min(1),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(["error", "warn", "info", "debug"]).default("info"),
  // 토큰 서명 키(인프라 Secrets Manager `auth/jwt-secret`). 감지 이벤트 경로가 기기 토큰을 확인할 때 씁니다(#100 임시, #94·#96이 바꿈).
  // 없으면 서버는 켜지되 기기 토큰을 모두 거절합니다.
  AUTH_JWT_SECRET: z.string().min(1).optional(),
  // 갱신 토큰 쿠키로 부르는 요청의 `Origin` 허용 목록(쉼표로 나눔, 명세 부록 B 234·236번, #82). 없으면 쿠키로 부르는 요청은 모두 거절합니다.
  WEB_ORIGINS: z.string().optional(),
  // 실시간(WebSocket) 서버 여러 대 사이의 전달과 좌표 보관(인프라 이름 `REDIS_URL`, Valkey). 없으면 이 프로세스 안 메모리로 대신하고 서버 1대로만 씁니다(#101).
  REDIS_URL: z.string().min(1).optional(),
});

export type ApiEnv = z.infer<typeof envSchema>;

export function readEnv(source: NodeJS.ProcessEnv = process.env): ApiEnv {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    // 값은 적지 않고 키 이름만 알립니다.
    const keys = [...new Set(parsed.error.issues.map((issue) => issue.path.join(".")))];
    throw new Error(`환경변수를 확인해 주세요: ${keys.join(", ")}`);
  }
  return parsed.data;
}

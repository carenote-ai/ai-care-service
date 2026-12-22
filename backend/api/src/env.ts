import { z } from "zod";

// API가 읽는 환경변수. 여러 프로그램이 함께 쓰는 접속 값은 인프라의 이름(`DB_URL` 등)을 그대로 읽고,
// 이 프로그램만 쓰는 값에만 접두사를 붙입니다. (공통 규약 3-2, 명세 부록 B 234번)
// 설정 파일(config/detection.yaml) 로더는 #78이 만듭니다. 여기는 접속 값과 포트만 읽습니다.
const envSchema = z.object({
  DB_URL: z.string().min(1),
  // 요청 처리 DB 연결 풀의 최대 연결 수. 없거나 빈 문자열이면 10. 아웃박스 풀은 `DB_OUTBOX_POOL_MAX`로 따로 정하고 `startOutboxRuntime`이 읽습니다.
  DB_POOL_MAX: z.preprocess((value) => value || undefined, z.coerce.number().int().min(1).default(10)),
  API_PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(["error", "warn", "info", "debug"]).default("info"),
  // 토큰 서명 키(인프라 Secrets Manager `auth/jwt-secret`). 감지 이벤트 경로가 기기 토큰을 확인할 때 씁니다(#100 임시, #94·#96이 바꿈).
  // 없으면 서버는 켜지되 기기 토큰을 모두 거절합니다.
  AUTH_JWT_SECRET: z.string().min(1).optional(),
  // 갱신 토큰 쿠키로 부르는 요청의 `Origin` 허용 목록(쉼표로 나눔, 명세 부록 B 234·236번, #82). 없으면 쿠키로 부르는 요청은 모두 거절합니다.
  WEB_ORIGINS: z.string().optional(),
  // 실시간(WebSocket) 서버 여러 대 사이의 전달과 좌표 보관(인프라 이름 `REDIS_URL`, Valkey). 없으면 이 프로세스 안 메모리로 대신하고 서버 1대로만 씁니다(#101).
  REDIS_URL: z.string().min(1).optional(),
  // `_enc` 컬럼(상세 주소·전화번호·비상연락망·건강정보)을 로컬에서 암호화하는 32바이트 키(base64). 로컬·시험 전용이고 운영은 KMS를 씁니다.
  // #89 시드와 같은 이름입니다(`infra/local/.env.example`, PR #248). 운영(`NODE_ENV=production`)에서는 읽지 않습니다.
  FIELD_ENCRYPTION_LOCAL_KEY: z.string().min(1).optional(),
  // 운영 `_enc` 암호화 KMS 키 ID(별칭·ARN 가능, 값은 인프라가 넣음). 있으면 로컬 키 대신 KMS를 씁니다(#358).
  // 운영에서 없으면 대상자 API를 열지 않습니다. 실제로는 `createFieldCipherFromEnv`가 읽고, 여기는 이름을 적어 두는 자리입니다(빈 값 허용).
  FIELD_ENCRYPTION_KMS_KEY_ID: z.string().optional(),
  // 관리자 모의 낙상(명세 F-ADM-05, F-OPS-01, 부록 B 293번) 스위치. 정확히 `true`일 때만 켜고(`isMockFallEnabled`), 비어 있거나 다른 값이면 꺼짐입니다.
  // 운영에서 켤지는 보안 확인 전입니다(부록 B 299번).
  MOCK_FALL_ENABLED: z.string().optional(),
  // 감지 폰 푸시(`CHECK_STATE`, #1004). 워커와 같은 이름·뜻입니다: `fcm`이고 키 파일이 있을 때만 FCM으로 보내고, 아니면 보내지 않고 기록만 남깁니다.
  PUSH_PROVIDER: z.string().optional(),
  // Firebase 서비스 계정 키 파일 경로(값이 아니라 경로). `google-auth-library`가 읽습니다. 키 내용을 환경변수에 넣지 않습니다.
  GOOGLE_APPLICATION_CREDENTIALS: z.string().optional(),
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

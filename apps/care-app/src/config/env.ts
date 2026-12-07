// 빌드 때 정해지는 값. 앱 버전은 package.json의 version을 vite가 넣습니다(vite.config.ts의 define).
declare const __APP_VERSION__: string;

/** 앱 버전(`주.부.수`). 모든 요청의 `X-App-Version` 헤더와 "내 정보"에 씁니다. */
export const APP_VERSION: string = __APP_VERSION__;

/** API 주소 앞부분. 규약 5-3의 `/api/v1`이 기본이고, 다른 주소로 붙일 때만 `VITE_API_BASE_URL`로 바꿉니다. */
export const API_BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? "/api/v1";

/**
 * 서버(#82)가 붙기 전까지 개발 서버(`pnpm dev`)는 mock으로 돕니다. 빌드 결과물은 `VITE_USE_MOCK_API=true`를 줄 때만
 * mock을 쓰고, 주지 않으면 서버(`API_BASE_URL`)를 부릅니다. 통합할 때는 `src/mocks/`와 `bootstrap.ts`의 mock 분기를 지웁니다.
 */
export const USE_MOCK_API: boolean = import.meta.env.VITE_USE_MOCK_API
  ? import.meta.env.VITE_USE_MOCK_API === "true"
  : import.meta.env.DEV;

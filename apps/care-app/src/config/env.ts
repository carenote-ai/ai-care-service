// 빌드 때 정해지는 값. 앱 버전은 package.json의 version을 vite가 넣습니다(vite.config.ts의 define).
declare const __APP_VERSION__: string;

/** 앱 버전(`주.부.수`). 모든 요청의 `X-App-Version` 헤더와 "내 정보"에 씁니다. */
export const APP_VERSION: string = __APP_VERSION__;

/** API 주소 앞부분. 규약 5-3의 `/api/v1`이 기본이고, 다른 주소로 붙일 때만 `VITE_API_BASE_URL`로 바꿉니다. */
export const API_BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? "/api/v1";

/**
 * 서버(#82)가 붙기 전까지는 mock으로 돕니다. 통합할 때 `VITE_USE_MOCK_API=false`로 빌드하고
 * `src/mocks/`를 지우면 됩니다(`main.tsx`의 mock 연결 한 줄만 함께 뺍니다).
 */
export const USE_MOCK_API: boolean = import.meta.env.VITE_USE_MOCK_API !== "false";

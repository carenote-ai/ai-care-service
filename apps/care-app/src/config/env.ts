// 빌드 때 정해지는 값. 앱 버전은 package.json의 version을 vite가 넣습니다(vite.config.ts의 define).
declare const __APP_VERSION__: string;
declare const __OFFLINE_CACHE_DAY__: number;
declare const __LIVE_VIDEO_FALLBACK_SEC__: number;
declare const __DRAFT_HOUR__: number;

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

/** 서버 없이 보는 목록을 갱신하지 못했을 때 지우는 기한(일). `config/detection.yaml`의 `retention.offline_cache_day`를 빌드 때 읽어 넣습니다(코드에 숫자를 두지 않음). */
export const OFFLINE_CACHE_DAY: number = __OFFLINE_CACHE_DAY__;

/**
 * 새 APK를 받는 주소. 업데이트 안내(`CM-091`)의 "업데이트" 버튼이 폰의 브라우저로 엽니다(명세 05장, F-OPS-07 "APK 배포").
 * 값은 빌드 때 `VITE_APP_DOWNLOAD_URL`로 줍니다(GitHub Actions Variables). 없으면 버튼을 숨기고 안내 문구만 보입니다.
 */
export const APP_DOWNLOAD_URL: string | null = import.meta.env.VITE_APP_DOWNLOAD_URL || null;

/** 영상이 이만큼(초) 끊기거나 연결에 실패하면 실시간 스켈레톤으로 바꿉니다(F-LIVE-04). `config/detection.yaml`의 `live.video_fallback_sec`을 빌드 때 읽어 넣습니다. */
export const LIVE_VIDEO_FALLBACK_SEC: number = __LIVE_VIDEO_FALLBACK_SEC__;

/** 안부확인 입력 임시 저장을 지우는 기한(시간, F-VLOG-06). `config/detection.yaml`의 `retention.draft_hour`를 빌드 때 읽어 넣습니다(코드에 숫자를 두지 않음). */
export const DRAFT_HOUR: number = __DRAFT_HOUR__;

/**
 * API 주소 앞부분. 기본은 같은 도메인의 `/api/v1`입니다.
 * 운영은 `admin.carenote-ai.cloud`의 `/api`를 Ingress가 API로 넘기므로(infra/SPEC-apps.md 배포 구성) 같은 출처로 부릅니다.
 * 그래서 갱신 토큰 쿠키(`SameSite=Strict`, `Path=/api/v1/auth`)가 그대로 실리고 CORS가 필요 없습니다.
 * 다른 주소로 붙일 때만 `VITE_API_BASE_URL`로 바꿉니다.
 */
export const API_BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? "/api/v1";

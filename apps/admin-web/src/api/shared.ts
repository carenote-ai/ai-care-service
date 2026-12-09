// 기능별 API 파일(`auth.ts`, `recipients.ts` …)이 함께 쓰는 것. 새 기능 파일은 여기서 가져다 씁니다.
import { NetworkError, type Http } from "./client.js";

/**
 * 기능별 API 파일이 받는 HTTP 호출 묶음.
 * `anon`은 접근 토큰 없이(로그인·갱신), `authed`는 토큰을 실어 부릅니다(그 밖의 모든 호출).
 */
export interface ApiHttp {
  anon: Http;
  authed: Http;
}

/** 서버 응답을 contracts 스키마로 검사합니다. 맞지 않으면 `NetworkError`입니다. */
export function parsed<T>(schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new NetworkError("서버 응답 형식이 맞지 않습니다.");
  return result.data;
}

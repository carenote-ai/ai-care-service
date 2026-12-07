import type { HomeSummary } from "@ai-care/contracts";
import type { Http } from "./client.js";
import type { Me } from "./types.js";

/** 내 정보(역할, 상태). 홈을 정하는 데 씁니다(F-AUTH-05). */
export function getMe(http: Http): Promise<Me> {
  return http.request<Me>("GET", "/users/me");
}

/** 홈 화면용 건수 (명세 6장 8-5). */
export function getHomeSummary(http: Http): Promise<HomeSummary> {
  return http.request<HomeSummary>("GET", "/users/me/summary");
}

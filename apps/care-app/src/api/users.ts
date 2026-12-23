import type { HomeSummary, PasswordChangeRequest, PasswordChangeResponse, UserAbsence, UserAbsenceRequest } from "@ai-care/contracts";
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

/** 내 부재 기간(`GET /users/me/absence`, F-RCP-06). 진행 중이거나 예정인 부재가 없으면 `null`. 생활지원사·사회복지사만. */
export function getMyAbsence(http: Http): Promise<UserAbsence | null> {
  return http.request<UserAbsence | null>("GET", "/users/me/absence");
}

/** 부재 기간 설정(`PUT /users/me/absence`). 이미 있으면 바꿉니다. */
export function setMyAbsence(http: Http, body: UserAbsenceRequest): Promise<UserAbsence> {
  return http.request<UserAbsence>("PUT", "/users/me/absence", { body });
}

/** 부재 해제(`DELETE /users/me/absence`). */
export function clearMyAbsence(http: Http): Promise<null> {
  return http.request<null>("DELETE", "/users/me/absence");
}

/** 내 비밀번호 변경(`PATCH /users/me`, `CM-011`, F-AUTH-09). `refreshToken`은 이 기기의 세션을 남기려고 본문 방식에서만 보냅니다. */
export function changeMyPassword(http: Http, body: PasswordChangeRequest): Promise<PasswordChangeResponse> {
  return http.request<PasswordChangeResponse>("PATCH", "/users/me", { body });
}

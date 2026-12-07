import type { HomeSummary, DashboardItem } from "@ai-care/contracts";
import { createHttp, type Http, type HttpConfig, type SessionPort } from "./client.js";
import * as auth from "./auth.js";
import * as incidents from "./incidents.js";
import * as recipients from "./recipients.js";
import * as users from "./users.js";
import type { IncidentSummary, LoginRequest, LoginResponse, Me, RefreshResponse } from "./types.js";

export { ApiError, isForbidden, NetworkError } from "./client.js";
export type { HttpConfig, SessionPort } from "./client.js";
export type { IncidentSummary, LoginRequest, LoginResponse, Me, RefreshResponse, TokenDelivery } from "./types.js";

/** 앱이 부르는 API 전부. 화면은 이 객체의 함수만 부르고, 주소·헤더·갱신은 모릅니다. */
export interface CareApi {
  /** 토큰 없이 부르는 인증 호출 (로그인·갱신) */
  auth: {
    login(body: LoginRequest): Promise<LoginResponse>;
    refreshTokens(refreshToken: string | null): Promise<RefreshResponse>;
  };
  /** 토큰을 싣고 만료 때 한 번 갱신해 다시 보내는 호출 */
  logout(pushTokenId?: string): Promise<null>;
  getMe(): Promise<Me>;
  getHomeSummary(): Promise<HomeSummary>;
  listDashboardRecipients(): Promise<DashboardItem[]>;
  /** 사건 상세(긴급 창 카드에 쓰는 필드만) */
  getIncident(incidentId: string): Promise<IncidentSummary>;
}

/** `session`은 접근 토큰을 쥔 쪽입니다. 로그인·갱신은 토큰 없이, 나머지는 토큰을 싣고 부릅니다. */
export function createCareApi(config: HttpConfig, session: SessionPort): CareApi {
  const open: Http = createHttp(config);
  const authed: Http = createHttp(config, session);
  return {
    auth: {
      login: (body) => auth.login(open, body),
      refreshTokens: (refreshToken) => auth.refreshTokens(open, refreshToken),
    },
    logout: (pushTokenId) => auth.logout(authed, pushTokenId),
    getMe: () => users.getMe(authed),
    getHomeSummary: () => users.getHomeSummary(authed),
    listDashboardRecipients: () => recipients.listDashboardRecipients(authed),
    getIncident: (incidentId) => incidents.getIncident(authed, incidentId),
  };
}

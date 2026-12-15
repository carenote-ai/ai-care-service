import { createCareApi, type TokenDelivery } from "./api/index.js";
import { API_BASE_URL, APP_VERSION } from "./config/env.js";
import { tokenDelivery } from "./config/platform.js";
import { silentFeedback, type AlertFeedback } from "./features/emergency/feedback.js";
import { noPush, type PushSource } from "./push/index.js";
import { noRealtime, type RealtimeSource } from "./realtime/index.js";
import { SessionManager } from "./session/SessionManager.js";
import type { CrossTabRefresh } from "./session/crossTabRefresh.js";
import { createDevRefreshTokenStore, type RefreshTokenStore } from "./session/refreshTokenStore.js";
import type { Services } from "./session/SessionProvider.js";

export interface ServicesOptions {
  fetch: typeof fetch;
  baseUrl?: string;
  appVersion?: string;
  delivery?: TokenDelivery;
  refreshTokenStore?: RefreshTokenStore;
  /** 탭 사이 갱신 조정. 없으면 브라우저 기본(Web Locks·BroadcastChannel)을 씁니다. 시험이 가짜 탭을 넣습니다. */
  crossTab?: CrossTabRefresh;
  /** 사용자 WebSocket(`INCIDENT_UPDATED`). 없으면 연결하지 않습니다. */
  realtime?: RealtimeSource | ((session: SessionManager) => RealtimeSource);
  /** 앱이 켜져 있을 때 받는 푸시. 없으면 아무것도 오지 않습니다(네이티브 수신은 #98·#124). */
  push?: PushSource;
  /** 긴급 창이 뜰 때의 소리·진동. 없으면 내지 않습니다. */
  feedback?: AlertFeedback;
}

/** API 호출 함수와 세션을 이어 붙입니다. 서버냐 mock이냐는 `fetch` 하나로만 갈립니다. */
export function createServices(options: ServicesOptions): Services {
  const session = new SessionManager({
    delivery: options.delivery ?? tokenDelivery(),
    refreshTokenStore: options.refreshTokenStore ?? createDevRefreshTokenStore(),
    crossTab: options.crossTab,
  });
  const api = createCareApi(
    { baseUrl: options.baseUrl ?? API_BASE_URL, fetch: options.fetch, appVersion: options.appVersion ?? APP_VERSION },
    session,
  );
  session.attach(api);
  const realtime = typeof options.realtime === "function" ? options.realtime(session) : (options.realtime ?? noRealtime);
  return { api, session, realtime, push: options.push ?? noPush, feedback: options.feedback ?? silentFeedback };
}

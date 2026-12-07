import { createCareApi, type TokenDelivery } from "./api/index.js";
import { API_BASE_URL, APP_VERSION } from "./config/env.js";
import { tokenDelivery } from "./config/platform.js";
import { SessionManager } from "./session/SessionManager.js";
import { createDevRefreshTokenStore, type RefreshTokenStore } from "./session/refreshTokenStore.js";
import type { Services } from "./session/SessionProvider.js";

export interface ServicesOptions {
  fetch: typeof fetch;
  baseUrl?: string;
  appVersion?: string;
  delivery?: TokenDelivery;
  refreshTokenStore?: RefreshTokenStore;
}

/** API 호출 함수와 세션을 이어 붙입니다. 서버냐 mock이냐는 `fetch` 하나로만 갈립니다. */
export function createServices(options: ServicesOptions): Services {
  const session = new SessionManager({
    delivery: options.delivery ?? tokenDelivery(),
    refreshTokenStore: options.refreshTokenStore ?? createDevRefreshTokenStore(),
  });
  const api = createCareApi(
    { baseUrl: options.baseUrl ?? API_BASE_URL, fetch: options.fetch, appVersion: options.appVersion ?? APP_VERSION },
    session,
  );
  session.attach(api);
  return { api, session };
}

import { createAdminApi } from "./api/index.js";
import { API_BASE_URL } from "./config/env.js";
import { SessionManager } from "./session/SessionManager.js";
import type { CrossTabRefresh } from "./session/crossTabRefresh.js";
import type { Services } from "./session/SessionProvider.js";

/** 세션과 API를 이어 붙입니다. 시험은 `fetch`만 바꿔 같은 함수를 씁니다(탭 사이 시험은 가짜 `crossTab`도 넣음). */
export function createServices(fetchImpl: typeof fetch = (...args) => globalThis.fetch(...args), baseUrl = API_BASE_URL, crossTab?: CrossTabRefresh): Services {
  const session = new SessionManager(crossTab);
  const api = createAdminApi({ baseUrl, fetch: fetchImpl }, session);
  session.attach(api);
  return { api, session };
}

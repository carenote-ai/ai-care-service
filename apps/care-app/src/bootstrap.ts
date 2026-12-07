import { USE_MOCK_API } from "./config/env.js";
import { createServices } from "./services.js";
import type { Services } from "./session/SessionProvider.js";

/**
 * 앱이 쓸 서비스를 만듭니다. 서버(#82)가 붙기 전에는 mock 서버의 `fetch`를 쓰고, 통합할 때는 이 파일의 mock 분기와
 * `src/mocks/`를 지웁니다(`VITE_USE_MOCK_API=false`로 빌드하면 mock은 묶음에서 빠집니다).
 */
export async function createRuntimeServices(): Promise<Services> {
  if (USE_MOCK_API) {
    const { createMockServer, createStorageCookieJar, createStoragePersistence } = await import("./mocks/mockServer.js");
    // mock 전용 값: 서버의 `auth.access_token_ttl_min`(15분)·`auth.refresh_token_ttl_day`(30일)와 같은 길이로 흉내만 냅니다.
    const server = createMockServer({
      accessTokenTtlSec: 15 * 60,
      refreshTokenTtlSec: 30 * 24 * 60 * 60,
      cookieJar: createStorageCookieJar(),
      persistence: createStoragePersistence(),
    });
    // 접근 토큰 만료·로그인 풀림 흐름을 브라우저에서 눌러 보려는 확인용 손잡이입니다.
    (globalThis as { __careAppMock?: unknown }).__careAppMock = {
      expireAccessTokens: server.expireAccessTokens,
      revokeRefreshTokens: server.revokeRefreshTokens,
    };
    return createServices({ fetch: server.fetch });
  }
  return createServices({ fetch: window.fetch.bind(window) });
}

import { API_BASE_URL, APP_VERSION, USE_MOCK_API } from "./config/env.js";
import { isNativeShell } from "./config/platform.js";
import { createWebAlertFeedback } from "./features/emergency/feedback.js";
import { DRAFT_HOUR, OFFLINE_CACHE_DAY } from "./config/env.js";
import { createOfflineListStore } from "./offline/offlineList.js";
import { createOfflineViewLogQueue } from "./offline/offlineViewLogs.js";
import { createNativeSecureStorage } from "./offline/secureStorage.js";
import { createVisitLogDraftStore } from "./offline/visitLogDraft.js";
import { RecipientPhoneSession } from "./recipientPhone/phoneSession.js";
import { createDevRefreshTokenStore } from "./session/refreshTokenStore.js";
import { loadSecureRefreshTokenStore } from "./session/secureRefreshTokenStore.js";
import { createNativeDevicePermissions } from "./permissions/devicePermissions.js";
import { createStoragePushTokenStore } from "./push/pushTokenStore.js";
import { createNativePushSource, loadNativePushPlugin, readLaunchTap } from "./push/index.js";
import { emergencyBandTarget } from "./push/emergencyBand.js";
import { createWebSocketRealtime } from "./realtime/index.js";
import { createServices } from "./services.js";
import type { Services } from "./session/SessionProvider.js";

/**
 * 앱이 쓸 서비스를 만듭니다. 서버(#82)가 붙기 전에는 mock 서버의 `fetch`를 쓰고, 통합할 때는 이 파일의 mock 분기와
 * `src/mocks/`를 지웁니다(`VITE_USE_MOCK_API`를 주지 않은 빌드에서는 mock이 묶음에서 빠집니다).
 */
export async function createRuntimeServices(): Promise<Services> {
  if (USE_MOCK_API) {
    const { createMockServer, createStorageCookieJar, createStoragePersistence, MOCK_TOKEN_TTL } = await import("./mocks/mockServer.js");
    const { INCIDENT_SCENARIOS, seedIncidentList, startScenario } = await import("./mocks/incidentScenarios.js");
    const server = createMockServer({
      ...MOCK_TOKEN_TTL,
      cookieJar: createStorageCookieJar(),
      persistence: createStoragePersistence(),
    });
    // 접근 토큰 만료·로그인 풀림 흐름을 브라우저에서 눌러 보려는 확인용 손잡이입니다.
    (globalThis as { __careAppMock?: unknown }).__careAppMock = {
      expireAccessTokens: server.expireAccessTokens,
      revokeRefreshTokens: server.revokeRefreshTokens,
      // 사건이 생긴 것을 흉내 냅니다: 브라우저에서 `__careAppMock.incidents.create()`를 부르면 긴급 창이 뜹니다.
      incidents: server.incidents,
      emitPush: server.emitPush,
      // 실시간 연결 끊김(#240): `dropRealtime()` 뒤에 만든 사건은 알림이 오지 않고, `restoreRealtime()`으로 다시 인증되면 목록과 맞춰 창이 뜹니다.
      dropRealtime: server.dropRealtime,
      restoreRealtime: server.restoreRealtime,
      // 조치 저장(#132): `failNextActions(1)`을 부른 뒤 확인 창에서 "확인"을 누르면 저장 실패와 재시도를 볼 수 있고,
      // `failNextActions(1, { recorded: true })`는 서버가 기록한 뒤 응답만 잃는 경우입니다. `actions`는 서버가 기록한 조치입니다.
      failNextActions: server.failNextActions,
      actions: server.actions,
      actionAttempts: server.actionAttempts,
      calls119: server.calls119,
      // 사건 대응·사건 기록 화면을 상태별로 봅니다: `__careAppMock.scenarios.start("acting")`, 이름 목록은 `scenarios.names`.
      scenarios: {
        names: Object.keys(INCIDENT_SCENARIOS),
        start: (name: keyof typeof INCIDENT_SCENARIOS, overrides?: Parameters<typeof startScenario>[2]) =>
          startScenario(server.incidents, name, overrides),
        // 사건 목록(ST-030, #133)을 보려는 자료: 진행 중·대응 중·지난 사건 45건. `failNextLists(1)`은 목록 불러오기 실패를 보게 합니다.
        seedList: (pastCount?: number) => seedIncidentList(server.incidents, pastCount),
      },
      failNextLists: server.failNextLists,
    };
    return createServices({
      fetch: server.fetch,
      realtime: server.realtime,
      push: server.push,
      feedback: createWebAlertFeedback(),
      // 가짜 서버로 만든 APK에서도 권한 설정 화면은 실제 폰 설정을 읽습니다.
      devicePermissions: isNativeShell() ? createNativeDevicePermissions() : undefined,
    });
  }
  // 껍데기(Android)에서는 갱신 토큰과 서버 없이 보는 목록을 기기 암호화 저장소에 둡니다(F-OPS-07). PC 브라우저는 쓰지 않습니다.
  const secure = isNativeShell() ? createNativeSecureStorage() : null;
  // 긴급 알림을 눌러 내장 화면으로 열렸으면 그 알림입니다. 같은 누름으로 사건 화면으로 가고(푸시), 로그인 전이면 긴급 띠를 보입니다(#127).
  const launchTap = isNativeShell() ? takeLaunchTap() : null;
  return createServices({
    fetch: window.fetch.bind(window),
    refreshTokenStore: secure ? await loadSecureRefreshTokenStore(secure) : undefined,
    offlineList: secure ? createOfflineListStore({ storage: secure, retentionDay: OFFLINE_CACHE_DAY }) : undefined,
    offlineViewLogs: secure ? createOfflineViewLogQueue({ storage: secure }) : undefined,
    // 안부확인 입력 임시 저장도 같은 암호화 저장소에 둡니다(F-VLOG-06, #186). PC 브라우저는 Keystore 같은 보호가 없어 임시 저장을 하지 않습니다.
    visitLogDraft: secure ? createVisitLogDraftStore({ storage: secure, retentionHour: DRAFT_HOUR }) : undefined,
    realtime: (session) =>
      createWebSocketRealtime({
        url: realtimeUrl(API_BASE_URL),
        getToken: () => session.getAccessToken(),
        onTokenChange: (listener) => session.onAccessTokenChange(listener),
        refreshToken: () => session.refreshAccessToken(),
      }),
    feedback: createWebAlertFeedback(),
    // 앱이 앞에 있을 때 FCM 데이터와 "알림을 눌러 들어옴"을 받습니다(#125). PC 브라우저는 푸시를 받지 못하므로 연결하지 않습니다.
    push: isNativeShell() ? createNativePushSource(loadNativePushPlugin, launchTap) : undefined,
    emergencyBand: emergencyBandTarget(launchTap),
    devicePermissions: isNativeShell() ? createNativeDevicePermissions() : undefined,
    pushTokenStore: createStoragePushTokenStore(),
  });
}

/** `/api/v1` 또는 `https://<도메인>/api/v1` → `wss://<도메인>/api/v1/realtime` (명세 06장 5) */
export function realtimeUrl(apiBaseUrl: string, location: Pick<Location, "protocol" | "host"> = window.location): string {
  const absolute = /^https?:\/\//.test(apiBaseUrl) ? new URL(apiBaseUrl) : new URL(apiBaseUrl, `${location.protocol}//${location.host}`);
  absolute.protocol = absolute.protocol === "https:" ? "wss:" : "ws:";
  absolute.pathname = `${absolute.pathname.replace(/\/$/, "")}/realtime`;
  return absolute.toString();
}

/**
 * 내장 화면으로 열릴 때 주소 쿼리에 실린 알림 누름을 꺼내고 쿼리를 지웁니다(새로고침으로 되풀이하지 않게).
 * 쿼리가 없으면 `null`입니다(원격 화면, 일반 실행).
 */
export function takeLaunchTap(location: Pick<Location, "search" | "pathname" | "hash"> = window.location, history: Pick<History, "replaceState"> = window.history) {
  const tap = readLaunchTap(location.search);
  if (tap) history.replaceState(null, "", `${location.pathname}${location.hash}`);
  return tap;
}

/** 대상자 폰 토큰을 두는 키. 갱신 토큰(`refreshToken`)과 섞이지 않게 따로 둡니다(F-AUTH-11, #169). */
const RECIPIENT_TOKEN_KEY = "recipientDeviceToken";

/**
 * 대상자 폰 세션(F-AUTH-11, #169). 껍데기(Android)에서는 토큰을 기기 암호화 저장소에, 그 밖에서는 개발용 저장소에 둡니다.
 * mock 서버 빌드에서는 대상자 폰 경로가 없어 등록이 서버 연결 실패로 끝납니다(담당자 화면만 mock으로 봄).
 */
export async function createRuntimeRecipientPhone(): Promise<RecipientPhoneSession> {
  const secure = isNativeShell() ? createNativeSecureStorage() : null;
  const store = secure ? await loadSecureRefreshTokenStore(secure, RECIPIENT_TOKEN_KEY) : createDevRefreshTokenStore(window.localStorage, `cn.dev.${RECIPIENT_TOKEN_KEY}`);
  return new RecipientPhoneSession({ baseUrl: API_BASE_URL, fetch: window.fetch.bind(window), appVersion: APP_VERSION, store });
}

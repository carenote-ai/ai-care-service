import { createCareApi, type TokenDelivery } from "./api/index.js";
import { API_BASE_URL, APP_VERSION } from "./config/env.js";
import { tokenDelivery } from "./config/platform.js";
import { silentFeedback, type AlertFeedback } from "./features/emergency/feedback.js";
import type { DevicePermissions } from "./permissions/devicePermissions.js";
import { createPermissionStore } from "./permissions/permissionStore.js";
import type { OfflineListStore } from "./offline/offlineList.js";
import type { OfflineViewLogQueue } from "./offline/offlineViewLogs.js";
import type { VisitLogDraftStore } from "./offline/visitLogDraft.js";
import { createVersionGate } from "./version/versionGate.js";
import type { EmergencyBandTarget } from "./push/emergencyBand.js";
import { noPush, type PushSource } from "./push/index.js";
import { createMemoryPushTokenStore, type PushTokenStore } from "./push/pushTokenStore.js";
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
  /** 폰의 알림·절전·방해 금지 설정. 없으면(PC 브라우저) 권한 설정 화면을 건너뜁니다. */
  devicePermissions?: DevicePermissions;
  /** 이 기기의 `pushTokenId`를 두는 곳. 없으면 메모리에만 둡니다. */
  pushTokenStore?: PushTokenStore;
  /** 서버 없이 보는 목록. 없으면(PC 브라우저) 저장하지 않습니다. */
  offlineList?: OfflineListStore;
  /** 서버 없이 본 기록. 없으면(PC 브라우저) 남기지 않습니다. */
  offlineViewLogs?: OfflineViewLogQueue;
  /** 안부확인 입력 임시 저장. 없으면(PC 브라우저) 임시 저장을 하지 않습니다. */
  visitLogDraft?: VisitLogDraftStore;
  /** 로그인 전 긴급 띠가 보일 사건(#127). 없으면 띠를 보이지 않습니다. */
  emergencyBand?: EmergencyBandTarget | null;
}

/** API 호출 함수와 세션을 이어 붙입니다. 서버냐 mock이냐는 `fetch` 하나로만 갈립니다. */
export function createServices(options: ServicesOptions): Services {
  const session = new SessionManager({
    delivery: options.delivery ?? tokenDelivery(),
    refreshTokenStore: options.refreshTokenStore ?? createDevRefreshTokenStore(),
    crossTab: options.crossTab,
  });
  // 서버가 앱 버전을 거절하면(403 `CLIENT_VERSION_UNSUPPORTED`) 업데이트 안내(`CM-091`)로 바꿉니다.
  const versionGate = createVersionGate();
  const baseApi = createCareApi(
    {
      baseUrl: options.baseUrl ?? API_BASE_URL,
      fetch: options.fetch,
      appVersion: options.appVersion ?? APP_VERSION,
      onVersionUnsupported: (details) => versionGate.report(details),
    },
    session,
  );
  const pushTokenStore = options.pushTokenStore ?? createMemoryPushTokenStore();
  // 등록한 토큰의 ID를 이 기기에 남깁니다. 승인 대기 화면과 로그인 뒤 등록이 같은 길을 지납니다.
  const api: typeof baseApi = {
    ...baseApi,
    registerPushToken: async (body) => {
      const result = await baseApi.registerPushToken(body);
      pushTokenStore.set(result.pushTokenId);
      return result;
    },
  };
  session.attach(api);
  const realtime = typeof options.realtime === "function" ? options.realtime(session) : (options.realtime ?? noRealtime);
  const permissions = options.devicePermissions ? createPermissionStore(options.devicePermissions) : null;
  return { api, session, realtime, push: options.push ?? noPush, feedback: options.feedback ?? silentFeedback, permissions, pushTokenStore, offlineList: options.offlineList ?? null, offlineViewLogs: options.offlineViewLogs ?? null, visitLogDraft: options.visitLogDraft ?? null, versionGate, emergencyBand: options.emergencyBand ?? null };
}

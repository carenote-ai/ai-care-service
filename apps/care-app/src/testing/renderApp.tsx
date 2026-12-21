// 화면 시험 도우미: mock 서버와 연결한 앱을 메모리 라우터에 그립니다.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderResult } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate, type Location, type NavigateFunction } from "react-router-dom";
import { App } from "../App.js";
import { createMockServer, createMemoryCookieJar, type CookieJar, type MockServer } from "../mocks/mockServer.js";
import type { AlertFeedback } from "../features/emergency/feedback.js";
import type { DevicePermissions, PermissionStatus } from "../permissions/devicePermissions.js";
import { createServices } from "../services.js";
import { SessionProvider, type Services } from "../session/SessionProvider.js";
import type { CrossTabRefresh } from "../session/crossTabRefresh.js";
import type { RefreshTokenStore } from "../session/refreshTokenStore.js";
import type { TokenDelivery } from "../api/index.js";
import type { VisitLogDraftStore } from "../offline/visitLogDraft.js";
import { VisitLogDraftSync } from "../offline/VisitLogDraftSync.js";

/** 시험용 mock 값. 서버의 실제 설정값(접근 토큰 15분, 갱신 토큰 30일)과 같은 길이일 필요는 없습니다. */
export const TEST_MOCK = { accessTokenTtlSec: 60, refreshTokenTtlSec: 3600 } as const;

export function memoryRefreshTokenStore(): RefreshTokenStore {
  let value: string | null = null;
  return { get: () => value, set: (t) => (value = t), clear: () => (value = null) };
}

/** 소리·진동을 내지 않고 몇 번 불렸는지만 셉니다. */
export interface FakeFeedback extends AlertFeedback {
  alerts: number;
}

export interface Harness {
  server: MockServer;
  services: Services;
  cookieJar: CookieJar;
  feedback: FakeFeedback;
}

export function createHarness(
  options: {
    cookieJar?: CookieJar;
    delivery?: TokenDelivery;
    refreshTokenStore?: RefreshTokenStore;
    server?: MockServer;
    devicePermissions?: DevicePermissions;
    fetch?: typeof fetch;
    crossTab?: CrossTabRefresh;
    visitLogDraft?: VisitLogDraftStore;
  } = {},
): Harness {
  const cookieJar = options.cookieJar ?? createMemoryCookieJar();
  const server = options.server ?? createMockServer({ ...TEST_MOCK, cookieJar });
  const feedback: FakeFeedback = {
    alerts: 0,
    alert() {
      feedback.alerts += 1;
    },
  };
  const services = createServices({
    realtime: server.realtime,
    push: server.push,
    feedback,
    devicePermissions: options.devicePermissions,
    fetch: options.fetch ?? server.fetch,
    baseUrl: "/api/v1",
    appVersion: "0.0.0",
    delivery: options.delivery ?? "COOKIE",
    refreshTokenStore: options.refreshTokenStore ?? memoryRefreshTokenStore(),
    crossTab: options.crossTab,
    visitLogDraft: options.visitLogDraft,
  });
  return { server, services, cookieJar, feedback };
}

/** 시험이 라우터의 `navigate`를 꺼내 쓰고(주소로 직접 가는 경우 흉내), 지금 주소(`location`)를 읽게 합니다. */
export const router: { navigate: NavigateFunction | null; location: Location | null } = { navigate: null, location: null };
function NavigateProbe() {
  router.navigate = useNavigate();
  router.location = useLocation();
  return null;
}

export function renderApp(path = "/", harness: Harness = createHarness()): RenderResult & { harness: Harness } {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <SessionProvider services={harness.services}>
        <VisitLogDraftSync store={harness.services.visitLogDraft ?? null} />
        <MemoryRouter initialEntries={[path]}>
          <NavigateProbe />
          <App />
        </MemoryRouter>
      </SessionProvider>
    </QueryClientProvider>,
  );
  return { ...view, harness };
}

/** 폰 설정 흉내. `status`를 바꾸면 다음에 읽을 때 그 값이 나옵니다. `requests`는 누른 설정 요청입니다. */
export function fakeDevicePermissions(initial: Partial<PermissionStatus> = {}): DevicePermissions & { value: PermissionStatus; requests: string[] } {
  const fake = {
    value: { notifications: false, emergencyChannel: true, batteryExempt: false, dndAllowed: false, ...initial },
    requests: [] as string[],
    status: async () => ({ ...fake.value }),
    requestNotifications: async () => {
      fake.requests.push("notifications");
      fake.value.notifications = true;
    },
    requestBatteryExemption: async () => {
      fake.requests.push("battery");
      fake.value.batteryExempt = true;
    },
    requestDndAccess: async () => {
      fake.requests.push("dnd");
      fake.value.dndAllowed = true;
    },
  };
  return fake;
}

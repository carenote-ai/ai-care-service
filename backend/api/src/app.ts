import Fastify, { type FastifyInstance } from "fastify";
import fastifySwagger from "@fastify/swagger";
import fastifySwaggerUi from "@fastify/swagger-ui";
import { jsonSchemaTransform } from "fastify-type-provider-zod";
import { appErrorOf, collectServiceMetricsFromDb, metricsRegistry, ok, PROMETHEUS_CONTENT_TYPE, registerCommon, wsActiveConnections, type Logger } from "@ai-care/shared";
import type { DbExecutor } from "@ai-care/shared/queue";
import { deviceEventRoutes, type DeviceEventsDeps } from "./devices/device-events.routes.js";
import { authRoutes, type AuthDeps } from "./auth/index.js";
import { actionRoutes, type ActionRoutesDeps } from "./incidents/actions.routes.js";
import { helpRequestRoutes, type HelpRequestRoutesDeps } from "./help-requests/help-requests.routes.js";
import { reopeningRoutes, type ReopeningRoutesDeps } from "./incidents/reopenings.routes.js";
import { incidentRoutes, type IncidentRoutesDeps } from "./incidents/incidents.routes.js";
import { documentRoutes, type DocumentRoutesDeps } from "./documents/documents.routes.js";
import { visitLogRoutes, type VisitLogRoutesDeps } from "./visit-logs/visit-logs.routes.js";
import { notificationRoutes, type NotificationRoutesDeps } from "./notifications/index.js";
import { reportRoutes, type ReportRoutesDeps } from "./reports/reports.routes.js";
import { pushTokenRoutes, type PushTokenRoutesDeps } from "./push-tokens/index.js";
import { recipientRoutes, type RecipientRoutesDeps } from "./recipients/recipients.routes.js";
import { guardianRoutes, type GuardianRoutesDeps } from "./guardians/guardians.routes.js";
import { userRoutes } from "./users/users.routes.js";
import { auditLogRoutes } from "./audit-logs/audit-logs.routes.js";
import { trustPrivateProxies } from "./trust-proxy.js";
import { signupRoutes, type SignupRoutesDeps } from "./users/signup.routes.js";
import { agencyRoutes, type AgencyRoutesDeps } from "./agencies/agencies.routes.js";
import { adminOverviewRoutes, type AdminOverviewRoutesDeps } from "./admin-overview/overview.routes.js";
import { settingsRoutes, type SettingsRoutesDeps } from "./settings/settings.routes.js";
import { testAnalysisRoutes, type TestAnalysisRoutesDeps } from "./test-analyses/test-analyses.routes.js";
import { deviceStateRoutes, type DeviceStateDeps } from "./devices/device-state.routes.js";
import { deviceConfigRoutes, type DeviceConfigDeps } from "./devices/device-config.routes.js";
import { mockFallRoutes, type MockFallRoutesDeps } from "./mock-falls/mock-falls.routes.js";
import { statisticsRoutes, type StatisticsRoutesDeps } from "./statistics/statistics.routes.js";
import { deviceManagementRoutes, type DeviceManagementRoutesDeps } from "./devices/device-management.routes.js";
import { recipientDevicesRoutes } from "./recipient-devices/index.js";
import type { RecipientDevicesDeps } from "./recipient-devices/recipient-devices.service.js";
import type { RealtimeGateway } from "./realtime/gateway.js";
import { realtimeRoutes } from "./realtime/routes.js";
import { liveKitWebhookRoutes, liveRoutes, type LiveRoutesDeps } from "./live/live.routes.js";
import { offlineViewLogRoutes, type OfflineViewLogRoutesDeps } from "./offline-view-logs/offline-view-logs.routes.js";
import { createClientVersionCheck, type ClientVersionDeps } from "./auth/client-version.js";
import { chatRoutes, type ChatRoutesDeps } from "./chat/chat.routes.js";

export interface BuildAppOptions {
  logger: Logger;
  /**
   * API 앞 프록시 단계 수(config `http.trust_proxy_hops`, #641). `X-Forwarded-For`를 오른쪽에서 이만큼, 사설망 주소일 때만 믿고 그 앞 값을 `request.ip`로 씁니다(`trust-proxy.ts`).
   * 없으면 헤더를 믿지 않고 바로 앞 연결의 주소를 씁니다(프록시 없이 도는 시험).
   */
  trustProxyHops?: number;
  /** DB에 닿는지 확인하는 함수. 닿지 않으면 던집니다. */
  checkDatabase: () => Promise<void>;
  /** 감지 이벤트 경로(#100)의 의존성. 없으면 그 경로를 등록하지 않습니다(DB 없이 도는 시험). */
  deviceEvents?: DeviceEventsDeps;
  /** 감지 설정 `GET /devices/{deviceId}/config`(#95). 없으면 등록하지 않습니다. */
  deviceConfig?: DeviceConfigDeps;
  /** 로그인·토큰·`GET /users/me`(#82)의 의존성. 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). */
  auth?: AuthDeps;
  /** 담당자 가입 신청·승인·반려·재신청(#86)과 보호자 초대 코드 가입(#119). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키나 `_enc` 암호화 키가 없는 환경, DB 없이 도는 시험). */
  signup?: SignupRoutesDeps;
  /** 기관 목록 `GET /agencies`(#86). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). */
  agencies?: AgencyRoutesDeps;
  /** 대상자·담당자 배정(#90)의 의존성. 없으면 그 경로를 등록하지 않습니다(토큰 서명 키나 `_enc` 암호화 키가 없는 환경, DB 없이 도는 시험). */
  recipients?: RecipientRoutesDeps;
  /** 보호자 초대 코드·연결(#119). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). 보호자 가입은 `signup`이 엽니다. */
  guardians?: GuardianRoutesDeps;
  /** 사건 목록·상세·좌표·열람 연장(#130). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키나 `_enc` 암호화 키가 없는 환경, DB 없이 도는 시험). */
  incidents?: IncidentRoutesDeps;
  /** 조치 기록(#108). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). */
  actions?: ActionRoutesDeps;
  /** 도움 요청·본인 확인(#170). 대상자 폰 토큰 확인(#169)이 있을 때만 엽니다. */
  helpRequests?: HelpRequestRoutesDeps;
  /** 오탐으로 끝낸 사건 다시 열기(#179). 없으면 등록하지 않습니다. */
  reopenings?: ReopeningRoutesDeps;
  /** 도착·열람 보고와 로그인 전 긴급 띠(#126). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). */
  notifications?: NotificationRoutesDeps;
  /** 보고서 목록·상세·승인(#141). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). */
  reports?: ReportRoutesDeps;
  /** 푸시 토큰 등록(#97). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). */
  pushTokens?: PushTokenRoutesDeps;
  /** PDF 업로드·추출 조회(#152). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키나 S3 설정이 없는 환경, DB 없이 도는 시험). */
  documents?: DocumentRoutesDeps;
  /** 안부확인 정의·저장·조회·수정·취소(#114)와 추출 결과 확인 완료(#152). 없으면 그 경로를 등록하지 않습니다. */
  visitLogs?: VisitLogRoutesDeps;
  /** 관리자 모의 낙상(#415). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). 스위치가 꺼져 있어도 경로는 열고 403으로 답합니다. */
  mockFalls?: MockFallRoutesDeps;
  statistics?: StatisticsRoutesDeps;
  /** 기기 등록 코드(QR)·기기 목록·위치 라벨 수정·토큰 폐기(#94). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). */
  deviceManagement?: DeviceManagementRoutesDeps;
  /** 대상자 폰 등록 코드(QR)·등록·현황·연결 끊기(#169). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). */
  recipientDevices?: RecipientDevicesDeps;
  /** 설정값 조회 `GET /settings/detection`(#198). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). */
  settings?: SettingsRoutesDeps;
  /** 검증용 영상 분석 `POST /test-analyses`(#195). 없으면 그 경로를 등록하지 않습니다. */
  testAnalyses?: TestAnalysisRoutesDeps;
  /** 관리자 개요 `GET /admin/overview`(#191). 없으면 그 경로를 등록하지 않습니다. */
  adminOverview?: AdminOverviewRoutesDeps;
  /** 서버 없이 본 기록 올리기 `POST /offline-view-logs`(#123). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). */
  offlineViewLogs?: OfflineViewLogRoutesDeps;
  /** 앱 버전 확인(#123). 없으면 `X-App-Version`을 검사하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). 접두사는 `API_PREFIX`로 채웁니다. */
  clientVersion?: Omit<ClientVersionDeps, "prefix">;
  /** 보고서 질문 `POST /chat/questions`(#167). 없으면 그 경로를 등록하지 않습니다(토큰 서명 키가 없는 환경, DB 없이 도는 시험). */
  chat?: ChatRoutesDeps;
  /** 사용자·기기 WebSocket(`/api/v1/realtime`)과 `GET /devices/{deviceId}/state`(#101). 없으면 등록하지 않습니다. */
  realtime?: { gateway: RealtimeGateway; deviceState: DeviceStateDeps; allowedOrigins?: readonly string[] };
  /** 실시간 열람 토큰·연장과 LiveKit webhook(#182). 없으면 그 경로를 등록하지 않습니다. */
  live?: LiveRoutesDeps;
  /** `/metrics`를 읽을 때 체인·알림·조치·119 지표를 다시 셀 DB(F-OPS-02, #168). 없으면 그 지표는 비어 있습니다(DB 없이 도는 시험). */
  serviceMetricsDb?: Pick<DbExecutor, "execute">;
  /** API 문서(`/api/docs`, `/api/docs/json`)를 열지. 개발 환경에서만 켭니다(#898). 없으면 열지 않습니다. */
  isDocsEnabled?: boolean;
}

/** 모든 API 경로 앞에 붙는 접두사 (공통 규약 5-1) */
export const API_PREFIX = "/api/v1";
export const DOCS_PATH = "/api/docs";

/**
 * API 서버를 만듭니다. 서버를 열지는 않습니다(`listen`은 main.ts).
 * 다른 이슈의 기능은 `/api/v1` 아래 플러그인으로 더합니다.
 */
export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { logger, checkDatabase, deviceEvents, realtime } = options;
  const app = Fastify({ logger: false, trustProxy: options.trustProxyHops ? trustPrivateProxies(options.trustProxyHops) : false });

  registerCommon(app, { logger });

  // OpenAPI 문서는 라우트에 단 zod 스키마(contracts 스키마)에서 만듭니다. 라우트를 더하면 문서에 바로 보입니다.
  // 개발 환경에서만 엽니다(#898). 닫으면 문서 경로는 다른 없는 경로처럼 404입니다.
  if (options.isDocsEnabled === true) {
    await app.register(fastifySwagger, {
      openapi: {
        info: { title: "AI 돌봄 서비스 API", version: "0.0.0" },
      },
      transform: jsonSchemaTransform,
    });
    await app.register(fastifySwaggerUi, { routePrefix: DOCS_PATH });
  }

  // 상태 확인 경로는 접두사가 없습니다 (명세 06장 1).
  app.get("/health", { schema: { tags: ["ops"], summary: "살아 있음 확인 (의존성 확인 없음)" } }, async (request) =>
    ok(request.traceId, { status: "ok" }),
  );

  // 지표(F-OPS-02, #168). 상태 확인 경로처럼 접두사가 없고, 응답은 Prometheus 텍스트 형식이라 공통 봉투를 쓰지 않습니다.
  // 라벨에는 경로 틀·코드·개수만 있고 개인정보·ID가 없습니다. 밖에서 막을지(인그레스)는 인프라·보안이 정합니다.
  if (realtime) {
    metricsRegistry.setCollector("ws", () => wsActiveConnections.set(undefined, realtime.gateway.stats().connections));
  }
  if (options.serviceMetricsDb) {
    const db = options.serviceMetricsDb;
    metricsRegistry.setCollector("db", () => collectServiceMetricsFromDb(db));
  }
  app.get("/metrics", { schema: { tags: ["ops"], summary: "Prometheus 형식 지표" } }, async (_request, reply) => {
    const body = await metricsRegistry.render();
    return reply.type(PROMETHEUS_CONTENT_TYPE).send(body);
  });

  app.get("/ready", { schema: { tags: ["ops"], summary: "준비됨 확인 (DB 연결)" } }, async (request) => {
    try {
      await checkDatabase();
    } catch (error) {
      logger.warn("DB 연결 확인 실패", { traceId: request.traceId, err: error });
      throw appErrorOf("SERVICE_NOT_READY", { dependency: "database" });
    }
    return ok(request.traceId, { status: "ready" });
  });

  // 기능 모듈은 이 접두사 아래에 등록합니다.
  await app.register(
    async (v1) => {
      // #82(인증), #90(대상자) 등이 여기에 모듈을 더합니다.
      // 앱 버전 확인(#123)은 모든 모듈보다 앞에서 돕니다(본문 검증보다 먼저 403).
      if (options.clientVersion) {
        v1.addHook("onRequest", createClientVersionCheck({ ...options.clientVersion, prefix: API_PREFIX }));
      }
      if (deviceEvents) {
        await v1.register(deviceEventRoutes(deviceEvents));
      }
      if (options.deviceConfig) {
        await v1.register(deviceConfigRoutes(options.deviceConfig));
      }
      if (options.auth) {
        await v1.register(authRoutes(options.auth));
        await v1.register(userRoutes(options.auth, options.signup?.cipher));
        await v1.register(auditLogRoutes(options.auth));
      }
      if (options.signup) {
        await v1.register(signupRoutes(options.signup));
      }
      if (options.agencies) {
        await v1.register(agencyRoutes(options.agencies));
      }
      if (options.recipients) {
        await v1.register(recipientRoutes(options.recipients));
      }
      if (options.offlineViewLogs) {
        await v1.register(offlineViewLogRoutes(options.offlineViewLogs));
      }
      if (options.guardians) {
        await v1.register(guardianRoutes(options.guardians));
      }
      if (options.incidents) {
        await v1.register(incidentRoutes(options.incidents));
      }
      if (options.actions) {
        await v1.register(actionRoutes(options.actions));
      }
      if (options.helpRequests) {
        await v1.register(helpRequestRoutes(options.helpRequests));
      }
      if (options.reopenings) {
        await v1.register(reopeningRoutes(options.reopenings));
      }
      if (options.notifications) {
        await v1.register(notificationRoutes(options.notifications));
      }
      if (options.reports) {
        await v1.register(reportRoutes(options.reports));
      }
      if (options.chat) {
        await v1.register(chatRoutes(options.chat));
      }
      if (options.pushTokens) {
        await v1.register(pushTokenRoutes(options.pushTokens));
      }
      if (options.documents) {
        await v1.register(documentRoutes(options.documents));
      }
      if (options.visitLogs) {
        await v1.register(visitLogRoutes(options.visitLogs));
      }
      if (options.mockFalls) {
        await v1.register(mockFallRoutes(options.mockFalls));
      }
      if (options.statistics) {
        await v1.register(statisticsRoutes(options.statistics));
      }
      if (options.deviceManagement) {
        await v1.register(deviceManagementRoutes(options.deviceManagement));
      }
      if (options.recipientDevices) {
        await v1.register(recipientDevicesRoutes(options.recipientDevices));
      }
      if (options.adminOverview) {
        await v1.register(adminOverviewRoutes(options.adminOverview));
      }
      if (options.settings) {
        await v1.register(settingsRoutes(options.settings));
      }
      if (options.testAnalyses) {
        await v1.register(testAnalysisRoutes(options.testAnalyses));
      }
      if (options.live) {
        await v1.register(liveRoutes(options.live));
        await v1.register(liveKitWebhookRoutes(options.live));
      }
      if (realtime) {
        await v1.register(realtimeRoutes(realtime.gateway, { allowedOrigins: realtime.allowedOrigins }));
        await v1.register(deviceStateRoutes(realtime.deviceState));
      }
    },
    { prefix: API_PREFIX },
  );

  return app;
}

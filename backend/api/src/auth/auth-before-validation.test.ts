import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger, loadConfig, readLlmModelEnv } from "@ai-care/shared";
import { API_PREFIX, buildApp, type BuildAppOptions } from "../app.js";
import { createRecipientDeviceVerifier } from "../recipient-devices/recipient-device-auth.js";

// 인증이 필요한 경로는 인증 검사를 본문 검증보다 먼저 합니다(#898, 보안 1차 검증).
// 토큰 없이 부르면 본문·쿼리·경로 값이 틀려도 400이 아니라 401이어야, 토큰 없이 요청 형식을 더듬어 볼 수 없습니다.
// 모든 모듈을 가짜 의존성으로 등록하고 `/api/v1` 아래 경로를 모두 부릅니다. 가짜 의존성(DB 등)은 부르면 던지므로,
// 인증 검사가 DB에 닿기 전에 401을 내지 않으면 500이 되어 이 시험이 실패합니다.

const logger = createLogger({ service: "api", write: () => undefined });
const config = loadConfig();

/** 어떤 속성을 읽어도 자기 자신을 돌려주고, 부르면 던지는 가짜 */
function callableStub(): unknown {
  const target = function stubbed() {
    throw new Error("가짜 의존성을 불렀습니다");
  };
  const proxy: unknown = new Proxy(target, {
    get(_target, key) {
      if (key === "then") return undefined;
      if (key === Symbol.toPrimitive) return () => 0;
      if (key === Symbol.iterator) return function* () {};
      return proxy;
    },
    apply() {
      throw new Error("가짜 의존성을 불렀습니다");
    },
  });
  return proxy;
}

/** 모듈 의존성 가짜. 등록 때 값을 읽는 설정·로거·서명 키만 진짜이고, 나머지는 부르면 던집니다. */
function moduleStub(extra: Record<string, unknown> = {}): never {
  const base: Record<string | symbol, unknown> = {
    ...extra,
    config,
    logger,
    jwtSecret: "auth-before-validation-test-secret-0123456789",
    applied: { profile: "operation", config },
    // 대상자 폰 확인은 운영과 같은 함수입니다. 토큰이 없으면 DB에 닿지 않고 null입니다.
    verifyRecipientDevice: createRecipientDeviceVerifier({ db: callableStub() as never, jwtSecret: "auth-before-validation-test-secret-0123456789" }),
  };
  return new Proxy(base, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === "then") return undefined;
      return callableStub();
    },
  }) as never;
}

const MODULES = [
  "deviceEvents",
  "deviceConfig",
  "auth",
  "signup",
  "agencies",
  "recipients",
  "guardians",
  "incidents",
  "actions",
  "helpRequests",
  "reopenings",
  "notifications",
  "reports",
  "pushTokens",
  "documents",
  "visitLogs",
  "mockFalls",
  "statistics",
  "deviceManagement",
  "recipientDevices",
  "settings",
  "testAnalyses",
  "adminOverview",
  "offlineViewLogs",
  "chat",
  "live",
] as const satisfies readonly (keyof BuildAppOptions)[];

/**
 * 토큰 없이 부를 수 있는 경로. 여기에 없는 `/api/v1` 경로는 토큰이 없으면 본문과 상관없이 401이어야 합니다.
 * 새 공개 경로를 더할 때만 이 목록을 고칩니다.
 */
const PUBLIC_ROUTES = new Set([
  "POST /auth/sessions", // 로그인
  "POST /auth/tokens", // 갱신 토큰으로 새 접근 토큰
  "POST /users", // 담당자·보호자 가입 신청
  "GET /agencies", // 가입 화면의 기관 목록(토큰이 있으면 관리자 항목)
  "POST /devices", // 등록 코드로 감지 기기 등록
  "POST /recipient-devices", // 등록 코드로 대상자 폰 등록
  "POST /devices/:deviceId/events", // 기기 토큰. 검사 순서(401 → 409 → 400)는 F-DET-03이 정하고 preValidation에서 함
  "POST /notifications/:notificationId/events", // 로그인 토큰 또는 본문의 ackToken
  "GET /incidents/:incidentId/emergency-band", // 로그인 전 긴급 띠(X-Ack-Token)
  "POST /webhooks/livekit", // LiveKit 서명
]);

/** `printRoutes` 나무를 "METHOD /경로" 목록으로 폅니다. */
function routesOf(tree: string): { method: string; path: string }[] {
  const stack: string[] = [];
  const out: { method: string; path: string }[] = [];
  for (const line of tree.split("\n")) {
    const match = /^((?:[│ ] {3})*)[├└]── (.+?)(?: \(([A-Z, ]+)\))?$/.exec(line);
    if (!match) continue;
    const depth = (match[1] ?? "").length / 4;
    stack.length = depth;
    stack.push(match[2] ?? "");
    for (const method of (match[3] ?? "").split(", ").filter(Boolean)) {
      out.push({ method, path: stack.join("") });
    }
  }
  return out;
}

let app: FastifyInstance;

beforeAll(async () => {
  const options: BuildAppOptions = { logger, checkDatabase: () => Promise.resolve() };
  for (const key of MODULES) {
    Object.assign(options, { [key]: moduleStub() });
  }
  // 설정 모듈의 `llmModels`는 함수가 아니라 기동 때 읽은 값입니다. 값을 주어 LLM 모델 별칭 경로(#417)도 아래 검사에 들어가게 합니다.
  options.settings = moduleStub({ llmModels: readLlmModelEnv({ LLM_PROVIDER: "mock" }) });
  // 기기 상태 `GET /devices/{deviceId}/state`는 실시간 모듈과 함께 등록됩니다. WebSocket 경로(`/realtime`)는 아래 목록에서 뺍니다.
  const gateway = { start: () => Promise.resolve(), stop: () => Promise.resolve(), stats: () => ({ connections: 0 }) };
  options.realtime = { gateway: gateway as never, deviceState: moduleStub(), allowedOrigins: [] };
  app = await buildApp(options);
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

describe("인증 검사는 본문 검증보다 먼저 (#898)", () => {
  it("토큰 없이 틀린 본문·쿼리를 보내도 인증이 필요한 경로는 모두 401", async () => {
    const targets = routesOf(app.printRoutes({ commonPrefix: false }))
      .filter(({ method, path }) => path.startsWith(`${API_PREFIX}/`) && method !== "HEAD")
      .filter(({ method, path }) => !PUBLIC_ROUTES.has(`${method} ${path.slice(API_PREFIX.length)}`))
      .filter(({ path }) => path !== `${API_PREFIX}/realtime`);
    expect(targets.length).toBeGreaterThan(60);
    expect(targets).toContainEqual({ method: "GET", path: `${API_PREFIX}/devices/:deviceId/state` });

    const failures: string[] = [];
    for (const { method, path } of targets) {
      const hasBody = method === "POST" || method === "PUT" || method === "PATCH";
      const res = await app.inject({
        method: method as "GET",
        url: `${path.replace(/:[A-Za-z]+/g, "not-a-uuid")}?limit=-1&cursor=%00`,
        ...(hasBody ? { payload: { unexpected: ["x"], limit: -1 } } : {}),
      });
      if (res.statusCode !== 401) {
        failures.push(`${method} ${path} → ${res.statusCode}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("토큰 없이 깨진 JSON을 보내도 401 AUTH_TOKEN_INVALID", async () => {
    const res = await app.inject({
      method: "POST",
      url: `${API_PREFIX}/incidents/not-a-uuid/actions`,
      headers: { "content-type": "application/json" },
      payload: "{broken",
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("AUTH_TOKEN_INVALID");
  });

  it("공개 경로 목록은 실제로 있는 경로만 적는다", () => {
    const existing = new Set(
      routesOf(app.printRoutes({ commonPrefix: false })).map(({ method, path }) => `${method} ${path.slice(API_PREFIX.length)}`),
    );
    expect([...PUBLIC_ROUTES].filter((route) => !existing.has(route))).toEqual([]);
  });
});

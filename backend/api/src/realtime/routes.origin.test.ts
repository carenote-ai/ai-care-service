import { createLogger, loadConfig } from "@ai-care/shared";
import { createMemoryRedisHub } from "@ai-care/shared/realtime";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { buildApp } from "../app.js";
import { createRealtimeGateway } from "./gateway.js";
import { realScheduler } from "./scheduler.js";

// 다른 Origin에서 WebSocket 접속을 시도하면 연결을 열기 전에 거부합니다(#182 완료 조건, F-LIVE-01, 보안 SR-14·15). 실제 소켓으로 확인합니다.

const ALLOWED = "https://carenote-ai.cloud";

describe("WebSocket 접속 Origin 검사 (#182)", () => {
  let app: FastifyInstance;
  let port: number;

  beforeAll(async () => {
    const gateway = createRealtimeGateway({
      config: loadConfig(),
      scheduler: realScheduler,
      redis: createMemoryRedisHub().client(),
      logger: createLogger({ service: "test", write: () => undefined }),
      verifyUserToken: () => null,
      verifyDeviceToken: () => null,
      findDevice: async () => null,
      canViewRecipient: async () => false,
      currentCommands: async () => [],
      handleFrame: async () => ({ kind: "ACCEPTED", isRecheck: false }),
    });
    app = await buildApp({
      logger: createLogger({ service: "test", write: () => undefined }),
      checkDatabase: async () => undefined,
      realtime: {
        gateway,
        deviceState: { db: {} as never, verifyDeviceToken: () => null, modes: { current: async () => [] } as never, rechecks: {} as never },
        allowedOrigins: [ALLOWED],
      },
    });
    await app.listen({ port: 0, host: "127.0.0.1" });
    port = (app.server.address() as { port: number }).port;
  });

  afterAll(async () => {
    await app?.close();
  });

  /** 연결을 시도해 열렸는지, 거부됐으면 HTTP 상태를 돌려줍니다. */
  function attempt(origin: string | undefined): Promise<{ opened: boolean; status: number | null }> {
    return new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/realtime`, origin ? { headers: { Origin: origin } } : {});
      ws.on("open", () => {
        ws.close();
        resolve({ opened: true, status: null });
      });
      ws.on("unexpected-response", (_req, res) => resolve({ opened: false, status: res.statusCode ?? null }));
      ws.on("error", () => resolve({ opened: false, status: null }));
    });
  }

  it("허용하지 않은 Origin은 403으로 거부되고 연결이 열리지 않는다", async () => {
    expect(await attempt("https://evil.example")).toEqual({ opened: false, status: 403 });
  });

  it("허용한 Origin과 Origin이 없는 네이티브 연결은 열린다", async () => {
    expect((await attempt(ALLOWED)).opened).toBe(true);
    expect((await attempt(undefined)).opened).toBe(true);
  });
});

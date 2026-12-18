import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { Logger } from "./logger.js";
import { metricsRegistry, PROMETHEUS_CONTENT_TYPE, recordHttpRequest } from "./metrics/index.js";

export interface HealthServerOptions {
  service: string;
  port: number;
  logger: Logger;
}

export interface HealthServer {
  server: Server;
  close(): Promise<void>;
}

/**
 * 워커·DLQ 처리기가 컨테이너 상태 확인용으로 여는 가벼운 서버. `/health`와 `/metrics`(Prometheus 형식, F-OPS-02 #168)만 답합니다.
 * `/health`는 의존성을 확인하지 않습니다.
 */
export function startHealthServer(options: HealthServerOptions): Promise<HealthServer> {
  const { service, port, logger } = options;
  const server = createServer((req, res) => {
    const startedAt = performance.now();
    const traceId = randomUUID();
    const path = (req.url ?? "/").split("?")[0];
    const method = req.method ?? "GET";
    const record = (route: string | undefined) =>
      res.once("finish", () => recordHttpRequest({ method, route, statusCode: res.statusCode, durationSec: (performance.now() - startedAt) / 1000 }));
    res.setHeader("x-trace-id", traceId);
    if (method === "GET" && path === "/metrics") {
      record("/metrics");
      metricsRegistry.render().then(
        (body) => {
          res.statusCode = 200;
          res.setHeader("content-type", PROMETHEUS_CONTENT_TYPE);
          res.end(body);
        },
        () => {
          res.statusCode = 500;
          res.end();
        },
      );
      return;
    }
    res.setHeader("content-type", "application/json; charset=utf-8");
    if (method === "GET" && path === "/health") {
      record("/health");
      res.statusCode = 200;
      res.end(JSON.stringify({ data: { status: "ok", service }, meta: { traceId } }));
      return;
    }
    record(undefined);
    res.statusCode = 404;
    res.end(
      JSON.stringify({
        error: {
          code: "RESOURCE_NOT_FOUND",
          message: "요청한 경로를 찾을 수 없습니다.",
          details: null,
          traceId,
        },
      }),
    );
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", () => {
      logger.info("상태 확인 서버 시작", { port });
      resolve({
        server,
        close: () =>
          new Promise<void>((done, fail) => {
            server.close((err) => (err ? fail(err) : done()));
          }),
      });
    });
  });
}

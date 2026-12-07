import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import type { Logger } from "./logger.js";

export interface HealthServerOptions {
  service: string;
  port: number;
  logger: Logger;
}

export interface HealthServer {
  server: Server;
  close(): Promise<void>;
}

/** 워커·DLQ 처리기가 컨테이너 상태 확인용으로 여는 가벼운 서버. `/health`만 답합니다. 의존성은 확인하지 않습니다. */
export function startHealthServer(options: HealthServerOptions): Promise<HealthServer> {
  const { service, port, logger } = options;
  const server = createServer((req, res) => {
    const traceId = randomUUID();
    const path = (req.url ?? "/").split("?")[0];
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("x-trace-id", traceId);
    if (req.method === "GET" && path === "/health") {
      res.statusCode = 200;
      res.end(JSON.stringify({ data: { status: "ok", service }, meta: { traceId } }));
      return;
    }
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

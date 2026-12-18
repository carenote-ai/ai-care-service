import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { startHealthServer, type HealthServer } from "./health-server.js";
import { createLogger } from "./logger.js";
import { metricsRegistry } from "./metrics/index.js";

// 워커·DLQ 처리기의 상태 확인 서버 (`/health`, `/metrics` F-OPS-02 #168)

let server: HealthServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
  metricsRegistry.resetValues();
});

async function start(): Promise<string> {
  server = await startHealthServer({ service: "worker", port: 0, logger: createLogger({ service: "worker", write: () => undefined }) });
  return `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
}

describe("상태 확인 서버", () => {
  it("/health는 200과 공통 봉투를 준다", async () => {
    const base = await start();
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { status: string; service: string }; meta: { traceId: string } };
    expect(body.data).toEqual({ status: "ok", service: "worker" });
    expect(body.meta.traceId).toBe(res.headers.get("x-trace-id"));
  });

  it("/metrics는 Prometheus 형식으로 필수 지표를 내고 앞선 요청을 경로 틀로 센다", async () => {
    const base = await start();
    await fetch(`${base}/health`);
    await fetch(`${base}/x/123?token=abc`);
    const res = await fetch(`${base}/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/plain; version=0.0.4; charset=utf-8");
    const text = await res.text();
    for (const name of ["ws_active_connections", "http_requests_total", "http_request_duration_seconds", "report_jobs_pending"]) {
      expect(text).toMatch(new RegExp(`^# TYPE ${name} `, "m"));
    }
    expect(text).toMatch(/^http_requests_total\{method="GET",route="\/health",status_code="200"\} 1$/m);
    expect(text).toMatch(/^http_requests_total\{method="GET",route="unmatched",status_code="404"\} 1$/m);
    expect(text).not.toContain("abc");
    expect(text).not.toContain("/x/123");
  });
});

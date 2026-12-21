import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createLogger, listQuerySchema, ok } from "@ai-care/shared";
import { buildApp } from "./app.js";

const logger = createLogger({ service: "api", write: () => undefined });
let app: FastifyInstance | undefined;

async function start(checkDatabase: () => Promise<void>, isDocsEnabled = false) {
  app = await buildApp({ logger, checkDatabase, isDocsEnabled });
  return app;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("/health와 /ready", () => {
  it("DB가 꺼져 있어도 /health는 200", async () => {
    const server = await start(() => Promise.reject(new Error("connect ECONNREFUSED")));
    const res = await server.inject("/health");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("ok");
    expect(res.json().meta.traceId).toBe(res.headers["x-trace-id"]);
  });

  it("DB가 켜져 있으면 /ready는 200", async () => {
    const server = await start(() => Promise.resolve());
    const res = await server.inject("/ready");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe("ready");
  });

  it("DB가 꺼지면 /ready는 503이고 내부 사정을 새지 않는다", async () => {
    const server = await start(() => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5:5432")));
    const res = await server.inject("/ready");
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("SERVICE_NOT_READY");
    expect(res.body).not.toContain("10.0.0.5");
  });
});

describe("/metrics (F-OPS-02, #168)", () => {
  it("필수 지표를 Prometheus 형식으로 내고, 경로 라벨은 실제 경로가 아니라 경로 틀이다", async () => {
    const server = await start(() => Promise.resolve());
    await server.inject("/health");
    await server.inject("/api/v1/incidents/3f1c9d2e-0000-4000-8000-000000000001?name=홍길동");
    const res = await server.inject("/metrics");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/plain; version=0.0.4; charset=utf-8");
    for (const name of ["ws_active_connections", "http_requests_total", "http_request_duration_seconds", "report_jobs_pending"]) {
      expect(res.body).toMatch(new RegExp(`^# TYPE ${name} `, "m"));
    }
    expect(res.body).toMatch(/^http_requests_total\{method="GET",route="\/health",status_code="200"\} \d+$/m);
    expect(res.body).toMatch(/^http_request_duration_seconds_count\{method="GET",route="\/health",status_code="200"\} \d+$/m);
    // 맞는 경로가 없는 요청은 `unmatched` 한 줄로 모이고 ID·쿼리가 라벨에 들어가지 않습니다.
    expect(res.body).toMatch(/^http_requests_total\{method="GET",route="unmatched",status_code="404"\} \d+$/m);
    expect(res.body).not.toContain("3f1c9d2e");
    expect(res.body).not.toContain("홍길동");
  });
});

describe("/api/docs", () => {
  it("문서를 켜지 않으면(운영) 화면과 JSON이 열리지 않는다 (#898)", async () => {
    const server = await start(() => Promise.resolve());
    await server.ready();
    for (const url of ["/api/docs", "/api/docs/json", "/api/docs/yaml", "/api/docs/static/index.html"]) {
      const res = await server.inject(url);
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe("RESOURCE_NOT_FOUND");
    }
  });

  it("문서를 켜면(개발) 화면이 열린다", async () => {
    const server = await start(() => Promise.resolve(), true);
    await server.ready();
    const res = await server.inject("/api/docs");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
  });

  it("시험용 경로를 하나 더하면 문서에 바로 보인다", async () => {
    const server = await start(() => Promise.resolve(), true);
    // 시험용 경로는 테스트 코드 안에서만 등록합니다. 실행 빌드에는 넣지 않습니다.
    await server.register(
      async (v1) => {
        v1.get(
          "/probe-items",
          { schema: { tags: ["probe"], querystring: listQuerySchema.extend({ kind: z.string().optional() }) } },
          async (request) => ok(request.traceId, []),
        );
      },
      { prefix: "/api/v1" },
    );
    await server.ready();
    const res = await server.inject("/api/docs/json");
    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toMatch(/^3\./);
    expect(Object.keys(spec.paths)).toContain("/api/v1/probe-items");
    const names = spec.paths["/api/v1/probe-items"].get.parameters.map((p: { name: string }) => p.name);
    expect(names).toEqual(expect.arrayContaining(["cursor", "limit", "kind"]));
  });
});

describe("접두사", () => {
  it("/api/v1 밖의 없는 경로는 404 RESOURCE_NOT_FOUND", async () => {
    const server = await start(() => Promise.resolve());
    const res = await server.inject("/api/v1/nothing");
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("RESOURCE_NOT_FOUND");
  });
});

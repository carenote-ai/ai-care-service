import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createLogger } from "../logger.js";
import { ok, okList } from "./envelope.js";
import { AppError } from "./errors.js";
import { encodeCursor, listQuerySchema } from "./pagination.js";
import { registerCommon } from "./register.js";
import { serverTimeMeta } from "./server-time.js";

const lines: string[] = [];
const logger = createLogger({ service: "test", write: (line) => void lines.push(line) });

async function build() {
  const app = Fastify({ logger: false });
  registerCommon(app, { logger });
  // 시험용 경로는 테스트 코드 안에서만 등록합니다.
  await app.register(
    async (v1) => {
      v1.get("/items", { schema: { querystring: listQuerySchema } }, async (request) => {
        const { limit } = request.query as z.infer<typeof listQuerySchema>;
        const items = Array.from({ length: Math.min(limit, 2) }, (_, i) => ({ id: String(i) }));
        return okList(request.traceId, items, limit > 2 ? encodeCursor({ after: "1" }) : null);
      });
      v1.get("/time", async (request) => ok(request.traceId, { hello: "world" }, serverTimeMeta(new Date("2026-12-07T00:00:00Z"))));
      v1.get("/boom", async () => {
        throw new Error("내부 사정: 010-1234-5678");
      });
      v1.get("/conflict", async () => {
        throw new AppError("INCIDENT_ALREADY_CLOSED", 409, "이미 종료된 사건입니다.", { status: "RESOLVED" });
      });
      v1.post("/echo", async (request) => ok(request.traceId, { received: true }));
    },
    { prefix: "/api/v1" },
  );
  await app.ready();
  return app;
}

const apps: Awaited<ReturnType<typeof build>>[] = [];
afterEach(async () => {
  lines.length = 0;
  await Promise.all(apps.splice(0).map((app) => app.close()));
});
async function setup() {
  const app = await build();
  apps.push(app);
  return app;
}

describe("공통 응답과 오류", () => {
  it("성공 응답에 meta.traceId가 있고 응답 헤더와 같다", async () => {
    const app = await setup();
    const res = await app.inject("/api/v1/time");
    const body = res.json();
    expect(res.statusCode).toBe(200);
    expect(body.meta.traceId).toBe(res.headers["x-trace-id"]);
    expect(body.meta.serverTime).toBe("2026-12-07T00:00:00.000Z");
  });

  it("요청의 추적 ID가 모양에 맞으면 이어 받는다", async () => {
    const app = await setup();
    const res = await app.inject({ url: "/api/v1/time", headers: { "x-trace-id": "trace-abcdef12" } });
    expect(res.json().meta.traceId).toBe("trace-abcdef12");
  });

  it("모양이 이상한 추적 ID는 버리고 새로 만든다", async () => {
    const app = await setup();
    const res = await app.inject({ url: "/api/v1/time", headers: { "x-trace-id": "x y\u0000z" } });
    expect(res.json().meta.traceId).not.toContain(" ");
    expect(res.json().meta.traceId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("limit=101이면 400 VALIDATION_FAILED와 traceId", async () => {
    const app = await setup();
    const res = await app.inject("/api/v1/items?limit=101");
    expect(res.statusCode).toBe(400);
    const { error } = res.json();
    expect(error.code).toBe("VALIDATION_FAILED");
    expect(error.traceId).toBe(res.headers["x-trace-id"]);
    expect(error.details.fields[0].field).toBe("limit");
    expect(typeof error.message).toBe("string");
  });

  it("다음 쪽이 있으면 meta.nextCursor가 온다", async () => {
    const app = await setup();
    const more = await app.inject("/api/v1/items?limit=5");
    expect(more.json().meta.nextCursor).toEqual(expect.any(String));
    const last = await app.inject("/api/v1/items?limit=2");
    expect(last.json().meta.nextCursor).toBeNull();
  });

  it("없는 경로는 404 RESOURCE_NOT_FOUND", async () => {
    const app = await setup();
    const res = await app.inject("/api/v1/nothing");
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe("RESOURCE_NOT_FOUND");
    expect(res.json().error.traceId).toBe(res.headers["x-trace-id"]);
  });

  it("처리하지 못한 예외는 500 INTERNAL_ERROR이고 내용을 새지 않는다", async () => {
    const app = await setup();
    const res = await app.inject("/api/v1/boom");
    expect(res.statusCode).toBe(500);
    const { error } = res.json();
    expect(error.code).toBe("INTERNAL_ERROR");
    expect(error.traceId).toBe(res.headers["x-trace-id"]);
    expect(res.body).not.toContain("010-1234-5678");
    expect(lines.join("\n")).not.toContain("010-1234-5678");
  });

  it("AppError는 코드·상태·details를 그대로 낸다", async () => {
    const app = await setup();
    const res = await app.inject("/api/v1/conflict");
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({ code: "INCIDENT_ALREADY_CLOSED", details: { status: "RESOLVED" } });
  });

  it("깨진 JSON 본문은 400 VALIDATION_FAILED", async () => {
    const app = await setup();
    const res = await app.inject({ method: "POST", url: "/api/v1/echo", headers: { "content-type": "application/json" }, payload: "{깨짐" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("VALIDATION_FAILED");
  });

  it("요청 로그에 쿼리 문자열과 본문을 남기지 않는다", async () => {
    const app = await setup();
    await app.inject("/api/v1/time?token=abc-secret");
    const log = lines.join("\n");
    expect(log).toContain("/api/v1/time");
    expect(log).not.toContain("abc-secret");
  });
});

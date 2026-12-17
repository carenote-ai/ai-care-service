import { describe, expect, it } from "vitest";
import { MetricDefinitionError, MetricsRegistry } from "./registry.js";

describe("지표 등록부 (F-OPS-02, #168)", () => {
  it("카운터·게이지·히스토그램을 Prometheus 텍스트 형식으로 낸다", async () => {
    const registry = new MetricsRegistry();
    const requests = registry.counter({ name: "http_requests_total", help: "요청 수", labelNames: ["method", "route"] });
    const connections = registry.gauge({ name: "ws_active_connections", help: "연결 수" });
    const duration = registry.histogram({ name: "x_duration_seconds", help: "시간", buckets: [0.1, 1] });

    requests.inc({ method: "GET", route: "/api/v1/incidents/:incidentId" });
    requests.inc({ method: "GET", route: "/api/v1/incidents/:incidentId" });
    connections.set(undefined, 3);
    duration.observe(undefined, 0.05);
    duration.observe(undefined, 0.5);
    duration.observe(undefined, 5);

    const text = await registry.render();
    expect(text).toContain("# TYPE http_requests_total counter");
    expect(text).toContain('http_requests_total{method="GET",route="/api/v1/incidents/:incidentId"} 2');
    expect(text).toContain("# TYPE ws_active_connections gauge");
    expect(text).toContain("ws_active_connections 3");
    expect(text).toContain("# TYPE x_duration_seconds histogram");
    expect(text).toContain('x_duration_seconds_bucket{le="0.1"} 1');
    expect(text).toContain('x_duration_seconds_bucket{le="1"} 2');
    expect(text).toContain('x_duration_seconds_bucket{le="+Inf"} 3');
    expect(text).toContain("x_duration_seconds_sum 5.55");
    expect(text).toContain("x_duration_seconds_count 3");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("라벨 값의 따옴표·역슬래시·줄바꿈을 이스케이프한다", async () => {
    const registry = new MetricsRegistry();
    const c = registry.counter({ name: "x_total", help: "x", labelNames: ["reason"] });
    c.inc({ reason: 'a"b\\c\nd' });
    expect(await registry.render()).toContain('x_total{reason="a\\"b\\\\c\\nd"} 1');
  });

  it("개인정보로 보이는 라벨 이름과 snake_case가 아닌 이름은 만들 때 던진다", () => {
    const registry = new MetricsRegistry();
    for (const label of ["name", "userName", "phone", "accessToken", "address"]) {
      expect(() => registry.counter({ name: `x_${label.toLowerCase()}_total`, help: "x", labelNames: [label] })).toThrow(MetricDefinitionError);
    }
    expect(() => registry.counter({ name: "httpRequests", help: "x" })).toThrow(MetricDefinitionError);
    expect(() => registry.counter({ name: "x_total", help: "x", labelNames: ["le"] })).toThrow(MetricDefinitionError);
  });

  it("정의에 없는 라벨이나 빠진 라벨은 던지고, 같은 이름은 두 번 만들 수 없다", () => {
    const registry = new MetricsRegistry();
    const c = registry.counter({ name: "x_total", help: "x", labelNames: ["step"] });
    expect(() => c.inc({})).toThrow(MetricDefinitionError);
    expect(() => c.inc({ step: "1", other: "y" } as never)).toThrow(MetricDefinitionError);
    expect(() => c.inc({ step: "1" }, -1)).toThrow(MetricDefinitionError);
    expect(() => registry.counter({ name: "x_total", help: "x" })).toThrow(MetricDefinitionError);
  });

  it("수집기가 던져도 나머지 지표를 내고 실패 수만 올린다(오류 내용은 내지 않음)", async () => {
    const registry = new MetricsRegistry();
    const g = registry.gauge({ name: "report_jobs_pending", help: "x" });
    registry.setCollector("report_queue", () => {
      throw new Error("postgres://user:secret@host/db");
    });
    registry.setCollector("ok", () => g.set(undefined, 7));
    const text = await registry.render();
    expect(text).toContain("report_jobs_pending 7");
    expect(text).toContain('metrics_collect_failures_total{collector="report_queue"} 1');
    expect(text).not.toContain("secret");
  });

  it("DB에서 센 분포(setSnapshot)를 누적 칸으로 그대로 낸다", async () => {
    const registry = new MetricsRegistry();
    const h = registry.histogram({ name: "push_delivery_latency_seconds", help: "x", labelNames: ["test"], buckets: [1, 5] });
    h.setSnapshot({ test: "true" }, { cumulativeCounts: [2, 3], sum: 9, count: 4 });
    const text = await registry.render();
    expect(text).toContain('push_delivery_latency_seconds_bucket{test="true",le="1"} 2');
    expect(text).toContain('push_delivery_latency_seconds_bucket{test="true",le="5"} 3');
    expect(text).toContain('push_delivery_latency_seconds_bucket{test="true",le="+Inf"} 4');
    expect(text).toContain('push_delivery_latency_seconds_count{test="true"} 4');
  });
});

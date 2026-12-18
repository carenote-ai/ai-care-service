import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { SpanStatusCode } from "@opentelemetry/api";
import { afterEach, describe, expect, it } from "vitest";
import { startTracing, withSpan, type TracingHandle } from "./tracing.js";

describe("OpenTelemetry 핵심 구간 (F-OPS-03, #168)", () => {
  let handle: TracingHandle | null = null;

  afterEach(async () => {
    await handle?.shutdown();
    handle = null;
  });

  it("수집기 주소가 없으면 켜지 않고, 구간은 함수 결과만 돌려준다", async () => {
    handle = startTracing("api", {});
    expect(handle.enabled).toBe(false);
    await expect(withSpan("x", { "app.trace_id": "t-1" }, async () => 42)).resolves.toBe(42);
  });

  it("빈 주소(`KEY=`)도 꺼진 것으로 본다", () => {
    handle = startTracing("api", { OTEL_EXPORTER_OTLP_ENDPOINT: "  " });
    expect(handle.enabled).toBe(false);
  });

  it("켜지면 구간 이름·서비스·traceId 속성을 남기고, 개인정보 키 이름은 버린다", async () => {
    const exporter = new InMemorySpanExporter();
    handle = startTracing("worker", {}, { spanProcessor: new SimpleSpanProcessor(exporter) });
    expect(handle.enabled).toBe(true);

    await withSpan("queue.process", { "app.trace_id": "trace-abc", phone: "01012345678", skipped: undefined }, async (span) => {
      span.setAttribute("app.outcome", "PROCESSED");
      span.setAttribute("guardianName", "홍길동");
    });

    const [span] = exporter.getFinishedSpans();
    expect(span?.name).toBe("queue.process");
    expect(span?.resource.attributes["service.name"]).toBe("worker");
    expect(span?.attributes).toEqual({ "app.trace_id": "trace-abc", "app.outcome": "PROCESSED" });
  });

  it("던지면 오류 이름만 표시하고 그대로 다시 던진다(오류 메시지는 넣지 않음)", async () => {
    const exporter = new InMemorySpanExporter();
    handle = startTracing("api", {}, { spanProcessor: new SimpleSpanProcessor(exporter) });

    class DeliveryError extends Error {
      override name = "DeliveryError";
    }
    await expect(
      withSpan("device_event.fall.save", undefined, async () => {
        throw new DeliveryError("010-1234-5678 에게 보내지 못함");
      }),
    ).rejects.toThrow(DeliveryError);

    const [span] = exporter.getFinishedSpans();
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.status.message).toBeUndefined();
    expect(span?.attributes["error.type"]).toBe("DeliveryError");
    expect(JSON.stringify(span?.attributes)).not.toContain("010-1234-5678");
    expect(span?.events).toEqual([]);
  });
});

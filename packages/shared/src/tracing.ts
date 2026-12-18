import { SpanStatusCode, trace, type Attributes } from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, type SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import { isSensitiveKey } from "./redact.js";

// OpenTelemetry 계측 (명세 02 F-OPS-03 `P1`, #168).
// API와 긴급 워커의 핵심 구간(기기 이벤트 접수의 사건 저장, 큐 메시지 처리)부터 넣습니다. 전 구간은 `P2`라 넣지 않습니다.
// 수집기 주소는 정하지 않았으므로(인프라 몫) `OTEL_EXPORTER_OTLP_ENDPOINT`가 있을 때만 켭니다. 없으면 구간은 아무 일도 하지 않습니다.

const TRACER_NAME = "ai-care";

/** 구간 속성에 넣을 수 있는 값. 개인정보 키 이름은 넣지 않습니다(`isSensitiveKey`). 값에는 ID·이름표만 넣습니다. */
export type SpanAttributes = Record<string, string | number | boolean | undefined>;

/** 구간 안에서 결과를 더할 때 씁니다. */
export interface SpanHandle {
  setAttribute(key: string, value: string | number | boolean): void;
}

export interface TracingHandle {
  /** 켜졌는지. 꺼져 있으면 `shutdown`은 아무 일도 하지 않습니다. */
  enabled: boolean;
  /** 남은 구간을 보내고 끕니다. 종료 신호를 받았을 때 부릅니다. */
  shutdown(): Promise<void>;
}

export interface StartTracingOptions {
  /** 시험용: 수출기 대신 쓸 처리기. 주면 환경변수와 무관하게 켭니다. */
  spanProcessor?: SpanProcessor;
}

let activeProvider: NodeTracerProvider | null = null;

function toAttributes(attrs: SpanAttributes | undefined): Attributes {
  const out: Attributes = {};
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || isSensitiveKey(key)) {
      continue;
    }
    out[key] = value;
  }
  return out;
}

/**
 * 프로세스 시작 때 한 번 부릅니다. `OTEL_EXPORTER_OTLP_ENDPOINT`(수집기 주소, 예: `http://collector:4318`)가 없으면 켜지 않습니다.
 * 주소와 헤더 같은 나머지 설정은 OpenTelemetry 표준 환경변수(`OTEL_EXPORTER_OTLP_*`)를 그대로 읽습니다.
 */
export function startTracing(service: string, env: NodeJS.ProcessEnv = process.env, options: StartTracingOptions = {}): TracingHandle {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim();
  if (!options.spanProcessor && !endpoint) {
    return { enabled: false, shutdown: async () => {} };
  }
  const processor = options.spanProcessor ?? new BatchSpanProcessor(new OTLPTraceExporter());
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ "service.name": service }),
    spanProcessors: [processor],
  });
  provider.register();
  activeProvider = provider;
  return {
    enabled: true,
    shutdown: async () => {
      if (activeProvider === provider) {
        activeProvider = null;
      }
      await provider.shutdown();
      trace.disable();
    },
  };
}

/**
 * `fn`을 구간 하나로 감쌉니다. 던지면 구간에 오류 표시를 하고 그대로 다시 던집니다(오류 메시지는 넣지 않고 이름만 넣습니다. 개인정보가 섞일 수 있음).
 * 계측이 꺼져 있으면 비용 없이 `fn`만 부릅니다.
 */
export async function withSpan<T>(name: string, attrs: SpanAttributes | undefined, fn: (span: SpanHandle) => Promise<T>): Promise<T> {
  const tracer = trace.getTracer(TRACER_NAME);
  return tracer.startActiveSpan(name, { attributes: toAttributes(attrs) }, async (span) => {
    const handle: SpanHandle = {
      setAttribute(key, value) {
        if (!isSensitiveKey(key)) {
          span.setAttribute(key, value);
        }
      },
    };
    try {
      return await fn(handle);
    } catch (error) {
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.setAttribute("error.type", error instanceof Error ? error.name : "UNKNOWN");
      throw error;
    } finally {
      span.end();
    }
  });
}

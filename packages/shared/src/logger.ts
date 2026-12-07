import { redact } from "./redact.js";

// 공통 규약 10장: JSON 한 줄, 필수 필드 ts·level·service·traceId·msg.
export type LogLevel = "error" | "warn" | "info" | "debug";

const LEVEL_ORDER: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

/** 있으면 함께 남기는 필드. 이 밖의 필드도 받지만 민감한 키는 로거가 가립니다. */
export interface LogFields {
  traceId?: string;
  incidentId?: string;
  userId?: string;
  messageType?: string;
  [key: string]: unknown;
}

export interface Logger {
  error(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  debug(msg: string, fields?: LogFields): void;
  child(bindings: LogFields): Logger;
}

export interface LoggerOptions {
  service: string;
  /** 이 레벨 이상만 남깁니다. 기본 `info`. `debug`는 로컬에서만 씁니다. */
  level?: LogLevel;
  bindings?: LogFields;
  /** 한 줄씩 받는 곳. 기본은 표준 출력입니다. */
  write?: (line: string) => void;
}

const FIXED_KEYS = new Set(["ts", "level", "service", "traceId", "msg"]);

export function createLogger(options: LoggerOptions): Logger {
  const threshold = LEVEL_ORDER[options.level ?? "info"];
  const write = options.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const bindings = options.bindings ?? {};

  function log(level: LogLevel, msg: string, fields?: LogFields): void {
    if (LEVEL_ORDER[level] > threshold) {
      return;
    }
    const merged = redact({ ...bindings, ...fields }) as Record<string, unknown>;
    const extra: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(merged)) {
      if (!FIXED_KEYS.has(key)) {
        extra[key] = value;
      }
    }
    const traceId = typeof merged.traceId === "string" ? merged.traceId : null;
    const record = {
      ts: new Date().toISOString(),
      level,
      service: options.service,
      traceId,
      msg,
      ...extra,
    };
    write(JSON.stringify(record));
  }

  return {
    error: (msg, fields) => log("error", msg, fields),
    warn: (msg, fields) => log("warn", msg, fields),
    info: (msg, fields) => log("info", msg, fields),
    debug: (msg, fields) => log("debug", msg, fields),
    child: (more) => createLogger({ ...options, bindings: { ...bindings, ...more } }),
  };
}

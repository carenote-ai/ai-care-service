import type { Logger } from "../logger.js";
import type { FetchLike } from "../ops-alert/discord-transport.js";

// 모의 119 호출 수단 (명세 03 F-ESC-07, 06장 8-7, 이슈 #104). Discord 119 신고 채널 웹훅과 가짜 구현(콘솔 로그)을 바꿔 끼웁니다.
// - 운영 알림(`DISCORD_OPS_WEBHOOK_URL`, #80)과는 다른 웹훅입니다. 같은 웹훅을 쓰면 호출 한도를 나눠 쓰게 됩니다(F-ESC-07 4번).
// - 웹훅 주소는 비밀값이라 환경변수로만 받고, 코드·로그·오류 문구·결과에 싣지 않습니다.
// - 실제 119로는 어떤 요청도 보내지 않습니다. 밖으로 나가는 요청은 Discord 119 신고 채널 하나뿐입니다.

/** `discord`면 Discord, 없거나 `console`이면 가짜 구현(콘솔 로그). 이름은 운영 알림(`OPS_ALERT_PROVIDER`)과 같은 모양으로 지은 `[제안]`입니다. */
export const MOCK_119_PROVIDER_ENV = "MOCK_119_PROVIDER";
/** 119 신고 채널 웹훅 주소. 이름은 `[제안]`이고 값 관리 방식은 보안 확인 전입니다. */
export const MOCK_119_WEBHOOK_ENV = "DISCORD_119_WEBHOOK_URL";

export type Mock119SendResult =
  | { ok: true; /** Discord 메시지 ID. 응답에 없으면 null */ messageId: string | null }
  /** 5xx, 제한시간 초과, 네트워크 오류: 2초·5초 뒤 다시 보냅니다. */
  | { ok: false; kind: "RETRYABLE"; reason: string }
  /** 429: `retryAfterSec`만큼 쉬고 다시 보내되, 긴급 큐 가시성을 넘으면 기다리지 않고 실패로 봅니다(부록 B 94번). */
  | { ok: false; kind: "RATE_LIMITED"; reason: string; retryAfterSec: number }
  /** 401·403·404와 그 밖의 4xx: 다시 해도 소용없으므로 바로 접수 실패입니다. */
  | { ok: false; kind: "FATAL"; reason: string };

export interface Mock119Transport {
  /** 메시지 한 통을 `?wait=true`로 보냅니다. 던지지 않고 결과로 돌려줍니다. 실패 사유는 `HTTP_500`·`TIMEOUT` 같은 코드만 씁니다. */
  send(content: string): Promise<Mock119SendResult>;
}

const DISCORD_HOSTS = ["discord.com", "discordapp.com"];

/** 주소가 틀리면 키 이름만 알리고 실패합니다(주소 값은 오류에 싣지 않습니다). */
function assertWebhookUrl(value: string): URL {
  let url: URL | null = null;
  try {
    url = new URL(value);
  } catch {
    url = null;
  }
  const hostOk = url !== null && DISCORD_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  if (url === null || url.protocol !== "https:" || !hostOk) {
    throw new Error(`환경변수를 확인해 주세요: ${MOCK_119_WEBHOOK_ENV}`);
  }
  return url;
}

export interface DiscordMock119Options {
  webhookUrl: string;
  /** 호출 한 번의 제한시간(초). 설정 `alert.mock119_timeout_sec`을 넘깁니다. */
  timeoutSec: number;
  fetch?: FetchLike;
}

/** Discord가 돌려주는 메시지 ID(숫자 문자열). 다른 모양이면 버립니다. */
function messageIdOf(body: unknown): string | null {
  if (typeof body === "object" && body !== null && "id" in body) {
    const id = (body as { id: unknown }).id;
    if (typeof id === "string" && /^\d{1,32}$/.test(id)) {
      return id;
    }
  }
  return null;
}

/** 429의 대기 시간(초). 본문 `retry_after`를 먼저 보고 없으면 `Retry-After` 헤더를 봅니다. 읽을 수 없으면 null. */
function retryAfterOf(body: unknown, headers: Headers): number | null {
  if (typeof body === "object" && body !== null && "retry_after" in body) {
    const value = (body as { retry_after: unknown }).retry_after;
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  const header = Number(headers.get("retry-after"));
  return headers.get("retry-after") !== null && Number.isFinite(header) && header >= 0 ? header : null;
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function createDiscordMock119Transport(options: DiscordMock119Options): Mock119Transport {
  const url = assertWebhookUrl(options.webhookUrl);
  // 접수 결과(메시지 ID)를 받으려고 `?wait=true`로 보냅니다(6장 8-7).
  url.searchParams.set("wait", "true");
  const target = url.toString();
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  return {
    async send(content) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutSec * 1000);
      try {
        const response = await doFetch(target, {
          method: "POST",
          headers: { "content-type": "application/json" },
          // 멘션을 막아 채널 전체 호출(@everyone)이 되지 않게 합니다.
          body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
          signal: controller.signal,
        });
        if (response.ok) {
          return { ok: true, messageId: messageIdOf(await readJson(response)) };
        }
        const reason = `HTTP_${response.status}`;
        if (response.status === 429) {
          const retryAfterSec = retryAfterOf(await readJson(response), response.headers);
          return retryAfterSec === null ? { ok: false, kind: "RETRYABLE", reason } : { ok: false, kind: "RATE_LIMITED", reason, retryAfterSec };
        }
        if (response.status >= 500) {
          return { ok: false, kind: "RETRYABLE", reason };
        }
        // 401·403·404와 그 밖의 4xx: 같은 요청을 다시 보내도 같습니다.
        return { ok: false, kind: "FATAL", reason };
      } catch (error) {
        // 오류 문구에 주소가 들어 있을 수 있어 종류만 남깁니다.
        const aborted = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
        return { ok: false, kind: "RETRYABLE", reason: aborted ? "TIMEOUT" : "NETWORK" };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** 가짜 웹훅이 한 번 부를 때 내는 결과: 성공, HTTP 상태, 제한시간 초과, 429(`retry_after` 초). */
export type FakeMock119Step = "OK" | "TIMEOUT" | { status: number } | { rateLimited: number };

function resultOf(step: FakeMock119Step, nextId: () => string): Mock119SendResult {
  if (step === "OK") {
    return { ok: true, messageId: nextId() };
  }
  if (step === "TIMEOUT") {
    return { ok: false, kind: "RETRYABLE", reason: "TIMEOUT" };
  }
  if ("rateLimited" in step) {
    return { ok: false, kind: "RATE_LIMITED", reason: "HTTP_429", retryAfterSec: step.rateLimited };
  }
  const reason = `HTTP_${step.status}`;
  if (step.status >= 200 && step.status < 300) {
    return { ok: true, messageId: nextId() };
  }
  return { ok: false, kind: step.status >= 500 || step.status === 429 ? "RETRYABLE" : "FATAL", reason };
}

/**
 * 로컬·시험용. Discord로 보내지 않고 콘솔 로그만 남깁니다(모의 119 메시지에는 개인정보가 없습니다).
 * `steps`를 순서대로 한 번씩 쓰고, 다 쓰면 `rest`를 계속 냅니다. 예: `new FakeMock119Transport(logger, [], { status: 500 })`은 늘 5xx입니다.
 */
export class FakeMock119Transport implements Mock119Transport {
  private attempts = 0;
  private ids = 0;
  /** 성공으로 "올라간" 메시지 내용 */
  readonly sent: string[] = [];

  constructor(
    private readonly logger: Logger,
    private steps: FakeMock119Step[] = [],
    private rest: FakeMock119Step = "OK",
  ) {}

  /** 결과 목록을 바꾸고 호출 횟수·기록을 0으로 되돌립니다. */
  setSteps(steps: FakeMock119Step[], rest: FakeMock119Step = "OK"): void {
    this.steps = steps;
    this.rest = rest;
    this.attempts = 0;
    this.sent.length = 0;
  }

  get attemptCount(): number {
    return this.attempts;
  }

  send(content: string): Promise<Mock119SendResult> {
    const step = this.steps[this.attempts] ?? this.rest;
    this.attempts += 1;
    const result = resultOf(step, () => `fake-${(this.ids += 1)}`);
    this.logger.info("가짜 모의 119", { attempt: this.attempts, succeeded: result.ok, ...(result.ok ? {} : { failure: result.reason }), content });
    if (result.ok) {
      this.sent.push(content);
    }
    return Promise.resolve(result);
  }
}

export interface Mock119TransportFromEnvOptions {
  logger: Logger;
  policy: { timeoutSec: number };
  fetch?: FetchLike;
}

/**
 * `MOCK_119_PROVIDER`가 `discord`면 Discord, 없거나 `console`이면 가짜 구현(콘솔 로그)입니다.
 * 운영 환경은 인프라가 `discord`와 웹훅 주소를 주입합니다(주소 관리 방식은 보안 확인 전).
 */
export function createMock119TransportFromEnv(env: NodeJS.ProcessEnv, options: Mock119TransportFromEnvOptions): Mock119Transport {
  const provider = env[MOCK_119_PROVIDER_ENV] ?? "console";
  if (provider === "console" || provider === "") {
    options.logger.info("모의 119는 가짜 구현(콘솔 로그)으로 보냅니다");
    return new FakeMock119Transport(options.logger);
  }
  if (provider === "discord") {
    const webhookUrl = env[MOCK_119_WEBHOOK_ENV];
    if (!webhookUrl) {
      throw new Error(`환경변수를 확인해 주세요: ${MOCK_119_WEBHOOK_ENV}`);
    }
    return createDiscordMock119Transport({ webhookUrl, timeoutSec: options.policy.timeoutSec, ...(options.fetch ? { fetch: options.fetch } : {}) });
  }
  throw new Error(`환경변수를 확인해 주세요: ${MOCK_119_PROVIDER_ENV}`);
}

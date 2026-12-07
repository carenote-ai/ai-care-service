import type { Logger } from "../logger.js";
import { FakeOpsAlertTransport, type OpsAlertTransport } from "./transport.js";

// 운영 채널 Discord 웹훅. 주소는 비밀값이라 환경변수 `DISCORD_OPS_WEBHOOK_URL`로만 받고,
// 코드·로그·오류 문구에 싣지 않습니다. 119 신고용 웹훅(#104)과는 다른 주소입니다. (명세 F-NTF-05, 06장 8-7)

export const OPS_ALERT_PROVIDER_ENV = "OPS_ALERT_PROVIDER";
export const OPS_WEBHOOK_ENV = "DISCORD_OPS_WEBHOOK_URL";

export type FetchLike = (url: string | URL, init: RequestInit) => Promise<Response>;

export interface DiscordTransportOptions {
  webhookUrl: string;
  /** 호출 제한시간(초). 설정 파일에서 읽은 값을 넘깁니다. */
  timeoutSec: number;
  fetch?: FetchLike;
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
    throw new Error(`환경변수를 확인해 주세요: ${OPS_WEBHOOK_ENV}`);
  }
  return url;
}

export function createDiscordTransport(options: DiscordTransportOptions): OpsAlertTransport {
  const url = assertWebhookUrl(options.webhookUrl).toString();
  const doFetch: FetchLike = options.fetch ?? ((target, init) => fetch(target, init));
  return {
    async send(content) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutSec * 1000);
      try {
        const response = await doFetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          // 멘션을 막아 운영 채널 전체 호출(@everyone)이 되지 않게 합니다.
          body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
          signal: controller.signal,
        });
        if (response.ok) {
          return { ok: true };
        }
        // 429와 5xx는 다시 보내 보고, 주소·권한 오류(4xx)는 다시 보내도 같으므로 바로 멈춥니다.
        const retryable = response.status === 429 || response.status >= 500;
        return { ok: false, retryable, reason: `HTTP_${response.status}` };
      } catch (error) {
        // 오류 문구에 주소가 들어 있을 수 있어 종류만 남깁니다.
        const aborted = controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
        return { ok: false, retryable: true, reason: aborted ? "TIMEOUT" : "NETWORK" };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export interface TransportFromEnvOptions {
  logger: Logger;
  policy: { timeoutSec: number };
  fetch?: FetchLike;
}

/**
 * `OPS_ALERT_PROVIDER`가 `discord`면 Discord, 없거나 `console`이면 가짜 구현(콘솔 로그)입니다.
 * 운영 환경은 인프라가 `discord`와 웹훅 주소(Secrets Manager `discord/ops-webhook-url`)를 주입합니다.
 */
export function createOpsAlertTransportFromEnv(env: NodeJS.ProcessEnv, options: TransportFromEnvOptions): OpsAlertTransport {
  const provider = env[OPS_ALERT_PROVIDER_ENV] ?? "console";
  if (provider === "console" || provider === "") {
    options.logger.info("운영 알림은 가짜 구현(콘솔 로그)으로 보냅니다");
    return new FakeOpsAlertTransport(options.logger);
  }
  if (provider === "discord") {
    const webhookUrl = env[OPS_WEBHOOK_ENV];
    if (!webhookUrl) {
      throw new Error(`환경변수를 확인해 주세요: ${OPS_WEBHOOK_ENV}`);
    }
    return createDiscordTransport({
      webhookUrl,
      timeoutSec: options.policy.timeoutSec,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
  }
  throw new Error(`환경변수를 확인해 주세요: ${OPS_ALERT_PROVIDER_ENV}`);
}

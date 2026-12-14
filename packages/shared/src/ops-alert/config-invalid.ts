import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { ConfigError, defaultConfigPath, loadAppliedConfigForStartup, type AppliedConfig, type LoadConfigOptions } from "../config/load.js";
import type { Logger } from "../logger.js";
import type { OpsAlertDedupe } from "./dedupe.js";
import { createOpsAlertTransportFromEnv, type FetchLike } from "./discord-transport.js";
import { createOpsAlerter, type OpsAlertPolicy } from "./send.js";

// 설정 파일이 비었거나 범위를 벗어나 서버가 켜지지 않을 때 운영 채널(Discord)로 알립니다(명세 01장 5, 이슈 #95 할 일 5).
// 설정은 서버를 켤 때 한 번 읽으므로 "설정 배포 때"도 이 기동 검사가 맡습니다.
//
// 설정 전체가 틀렸으므로 재시도 횟수·간격·제한시간을 `opsAlertPolicyFromConfig`로 읽을 수 없습니다. 코드에 숫자를 두지 않으려고
// 파일의 `common.alert`에서 그 세 키만 따로 읽고, 그 세 키마저 틀렸으면 알리지 못하고 로그만 남깁니다(PR 본문 "확인이 필요한 점").
// 알림에는 키 이름도 싣지 않습니다(알림 내용은 종류·사유 코드뿐, #80). 어느 키인지는 기동 실패 로그에 있습니다.
// 같은 파일 내용으로 다시 켜져도(재시작 반복) 알림은 한 번입니다. 파일 내용이 바뀌면 다시 알립니다.

/** 알림 사유 코드 */
export const CONFIG_INVALID_REASON = "CONFIG_FILE_INVALID";

const alertPolicyKeys = z.object({
  send_retry_count: z.number().int().min(1).max(10),
  send_retry_delays_sec: z.array(z.number().int().positive()),
  mock119_timeout_sec: z.number().int().positive(),
});

/** 틀린 설정 파일에서 운영 알림 재시도 값만 읽습니다. 읽지 못하면 null. */
export function opsAlertPolicyFromRawConfig(raw: unknown): OpsAlertPolicy | null {
  const common = typeof raw === "object" && raw !== null ? (raw as { common?: unknown }).common : undefined;
  const alert = typeof common === "object" && common !== null ? (common as { alert?: unknown }).alert : undefined;
  const parsed = alertPolicyKeys.safeParse(alert);
  if (!parsed.success || parsed.data.send_retry_delays_sec.length !== parsed.data.send_retry_count - 1) {
    return null;
  }
  return { attempts: parsed.data.send_retry_count, delaysSec: parsed.data.send_retry_delays_sec, timeoutSec: parsed.data.mock119_timeout_sec };
}

export interface ConfigInvalidAlertOptions {
  logger: Logger;
  env: NodeJS.ProcessEnv;
  /** 서버 여러 대·재시작 반복에서 한 번만 보내려고 씁니다(`createPgDedupe`). */
  dedupe: OpsAlertDedupe;
  /** 설정 파일 경로. 없으면 `defaultConfigPath()` */
  path?: string;
  /** 시험용 */
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

/** `CONFIG_INVALID` 운영 알림을 보냅니다. 던지지 않습니다. 보냈으면 true. */
export async function alertConfigInvalid(options: ConfigInvalidAlertOptions): Promise<boolean> {
  const { logger } = options;
  const path = options.path ?? defaultConfigPath(options.env);
  let text: string | null;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    text = null;
  }
  let raw: unknown;
  try {
    raw = text === null ? null : parseYaml(text);
  } catch {
    raw = null;
  }
  const policy = opsAlertPolicyFromRawConfig(raw);
  if (!policy) {
    logger.error("설정 파일의 alert 재시도 값도 읽을 수 없어 설정값 이상 운영 알림을 보내지 못함", { kind: "CONFIG_INVALID" });
    return false;
  }
  try {
    const sendOpsAlert = createOpsAlerter({
      transport: createOpsAlertTransportFromEnv(options.env, { logger, policy, ...(options.fetch ? { fetch: options.fetch } : {}) }),
      dedupe: options.dedupe,
      logger,
      policy,
      ...(options.sleep ? { sleep: options.sleep } : {}),
    });
    const contentHash = createHash("sha256")
      .update(text ?? "(없음)")
      .digest("hex")
      .slice(0, 16);
    const result = await sendOpsAlert({ kind: "CONFIG_INVALID", reason: CONFIG_INVALID_REASON, discriminator: `config:${contentHash}` });
    return result.status === "SENT";
  } catch {
    logger.error("설정값 이상 운영 알림을 보내지 못함", { kind: "CONFIG_INVALID" });
    return false;
  }
}

/**
 * 기동 때 설정을 읽습니다. 틀리면 기동 실패 로그(키 이름)를 남기고 운영 알림을 보낸 뒤 그대로 던집니다.
 * 부르는 쪽은 잡지 않고 종료합니다(`loadAppliedConfigForStartup`과 같음).
 */
export async function loadAppliedConfigForStartupWithAlert(
  options: Omit<ConfigInvalidAlertOptions, "path"> & { load?: LoadConfigOptions },
): Promise<AppliedConfig> {
  try {
    return loadAppliedConfigForStartup(options.logger, options.load ?? {});
  } catch (error) {
    if (error instanceof ConfigError) {
      await alertConfigInvalid({ ...options, ...(options.load?.path ? { path: options.load.path } : {}) });
    }
    throw error;
  }
}

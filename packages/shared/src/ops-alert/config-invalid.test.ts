import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, defaultConfigPath } from "../config/index.js";
import { createLogger } from "../logger.js";
import { alertConfigInvalid, loadAppliedConfigForStartupWithAlert, opsAlertPolicyFromRawConfig } from "./config-invalid.js";
import { createMemoryDedupe } from "./dedupe.js";

// 설정값이 비었거나 범위를 벗어나면 기동 때 Discord 운영 채널로 알린다 (01장 5, 이슈 #95 할 일 5·완료 조건 4).
const WEBHOOK = "https://discord.com/api/webhooks/1/test";
const env = { OPS_ALERT_PROVIDER: "discord", DISCORD_OPS_WEBHOOK_URL: WEBHOOK } as NodeJS.ProcessEnv;
const original = readFileSync(defaultConfigPath({}), "utf8");

function harness() {
  const lines: string[] = [];
  const posts: { url: string; body: string }[] = [];
  const logger = createLogger({ service: "api", write: (line) => void lines.push(line) });
  const fetch = (url: string | URL, init: RequestInit) => {
    posts.push({ url: String(url), body: String(init.body) });
    return Promise.resolve(new Response(null, { status: 204 }));
  };
  return { lines, posts, logger, fetch, sleep: () => Promise.resolve() };
}

describe("설정값 이상 운영 알림 (CONFIG_INVALID)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "config-invalid-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const write = (text: string) => {
    const path = join(dir, "detection.yaml");
    writeFileSync(path, text);
    return path;
  };

  it("값을 비운 설정으로 켜면 기동이 실패하고 Discord에 알림이 한 번 간다. 같은 파일로 다시 켜도 다시 보내지 않는다", async () => {
    const path = write(original.replace("score_threshold: 70", "score_threshold:"));
    const h = harness();
    const dedupe = createMemoryDedupe();
    const start = () => loadAppliedConfigForStartupWithAlert({ logger: h.logger, env, dedupe, fetch: h.fetch, sleep: h.sleep, load: { path } });

    await expect(start()).rejects.toBeInstanceOf(ConfigError);
    expect(h.posts).toHaveLength(1);
    expect(h.posts[0]?.url).toBe(WEBHOOK);
    const content = (JSON.parse(h.posts[0]?.body ?? "{}") as { content: string }).content;
    expect(content).toContain("CONFIG_INVALID");
    expect(content).toContain("CONFIG_FILE_INVALID");
    // 알림에는 키 이름·값을 싣지 않고, 어느 키인지는 기동 실패 로그에만 남습니다.
    expect(content).not.toContain("score_threshold");
    expect(h.lines.join("\n")).toContain("fall.score_threshold");

    await expect(start()).rejects.toBeInstanceOf(ConfigError);
    expect(h.posts).toHaveLength(1);
  });

  it("범위를 벗어난 값(최소 지원 버전 형식 포함)도 알린다. 파일 내용이 바뀌면 다시 알린다", async () => {
    const h = harness();
    const dedupe = createMemoryDedupe();
    const first = write(original.replace("inference_fps: 15", "inference_fps: -1"));
    await expect(loadAppliedConfigForStartupWithAlert({ logger: h.logger, env, dedupe, fetch: h.fetch, sleep: h.sleep, load: { path: first } })).rejects.toBeInstanceOf(ConfigError);
    const second = write(original.replace("min_supported_app_version: null", 'min_supported_app_version: "1.2"'));
    await expect(loadAppliedConfigForStartupWithAlert({ logger: h.logger, env, dedupe, fetch: h.fetch, sleep: h.sleep, load: { path: second } })).rejects.toBeInstanceOf(ConfigError);
    expect(h.posts).toHaveLength(2);
  });

  it("맞는 설정이면 알리지 않는다", async () => {
    const h = harness();
    const applied = await loadAppliedConfigForStartupWithAlert({ logger: h.logger, env, dedupe: createMemoryDedupe(), fetch: h.fetch, load: { path: write(original) } });
    expect(applied.config.device.config_poll_min).toBeGreaterThan(0);
    expect(h.posts).toHaveLength(0);
  });

  it("alert 재시도 값마저 틀리면 보내지 못하고 로그만 남긴다(코드에 숫자 기본값을 두지 않음)", async () => {
    const h = harness();
    const path = write(original.replace("send_retry_count: 3", "send_retry_count:"));
    expect(await alertConfigInvalid({ logger: h.logger, env, dedupe: createMemoryDedupe(), fetch: h.fetch, path })).toBe(false);
    expect(h.posts).toHaveLength(0);
    expect(h.lines.join("\n")).toContain("CONFIG_INVALID");
    expect(opsAlertPolicyFromRawConfig(null)).toBeNull();
    // 범위는 설정 스키마의 `alert` 그대로입니다(재시도 횟수 1~10, 간격 1개 이상).
    const alertOf = (alert: Record<string, unknown>) => ({ common: { alert: { send_retry_count: 3, send_retry_delays_sec: [2, 5], mock119_timeout_sec: 5, ...alert } } });
    expect(opsAlertPolicyFromRawConfig(alertOf({}))).toEqual({ attempts: 3, delaysSec: [2, 5], timeoutSec: 5 });
    expect(opsAlertPolicyFromRawConfig(alertOf({ send_retry_count: 11, send_retry_delays_sec: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1] }))).toBeNull();
    expect(opsAlertPolicyFromRawConfig(alertOf({ send_retry_count: 1, send_retry_delays_sec: [] }))).toBeNull();
  });
});

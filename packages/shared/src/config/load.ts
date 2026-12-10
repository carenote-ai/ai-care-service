import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { ZodError } from "zod";
import type { Logger } from "../logger.js";
import { configSchema, fileSchema, type DetectionConfig, type ProfileName } from "./schema.js";

// 설정 로더. 모든 코드는 숫자를 이 로더로만 읽고, 코드에 기본값을 두지 않습니다. (공통 규약 11, 이슈 #78)
// 설정 파일이 틀리면 값은 적지 않고 키 이름과 이유만 담은 ConfigError를 던집니다. 기동 때 실패해 로그에 남기려는 것입니다.

export const CONFIG_PATH_ENV = "DETECTION_CONFIG_PATH";

/** 이 파일에서 저장소 루트까지(src/config 또는 dist/config → 패키지 → packages → 루트) */
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env[CONFIG_PATH_ENV];
  return fromEnv && fromEnv.length > 0 ? resolve(fromEnv) : resolve(REPO_ROOT, "config/detection.yaml");
}

export interface ConfigProblem {
  /** 점으로 이은 키. 예: `alert.send_retry_delays_sec` */
  readonly key: string;
  readonly reason: string;
}

export class ConfigError extends Error {
  readonly problems: readonly ConfigProblem[];
  /** 문제가 된 키 목록. 로그 필드로 그대로 씁니다. */
  get keys(): string[] {
    return this.problems.map((problem) => problem.key);
  }
  constructor(problems: readonly ConfigProblem[]) {
    super(`설정 파일을 확인해 주세요: ${problems.map((p) => `${p.key} (${p.reason})`).join(", ")}`);
    this.name = "ConfigError";
    this.problems = problems;
  }
}

function problemsOf(error: ZodError, prefix: string[] = []): ConfigProblem[] {
  const problems: ConfigProblem[] = [];
  for (const issue of error.issues) {
    const base = [...prefix, ...issue.path.map(String)];
    if (issue.code === "unrecognized_keys") {
      for (const key of issue.keys) {
        problems.push({ key: [...base, key].join("."), reason: "모르는 키" });
      }
    } else if (issue.code === "invalid_type" && issue.input === undefined) {
      problems.push({ key: base.join("."), reason: "없음" });
    } else if (issue.code === "custom") {
      problems.push({ key: base.join("."), reason: issue.message });
    } else {
      // 값은 적지 않습니다.
      problems.push({ key: base.join("."), reason: "범위나 형식이 맞지 않음" });
    }
  }
  return problems;
}

function mergeProfile(common: Record<string, unknown>, profile: Record<string, unknown>): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const [section, values] of Object.entries(common)) {
    merged[section] = { ...(values as object), ...((profile[section] as object | undefined) ?? {}) };
  }
  return merged;
}

/** 적용된 프로필 이름과 그 프로필을 합친 설정. 설정값 조회(`GET /settings/detection`, #198)가 씁니다. */
export interface AppliedConfig {
  readonly profile: ProfileName;
  readonly config: DetectionConfig;
}

/** 이미 읽은 YAML 내용(JS 값)을 검사하고 `profile`에 맞춰 합칩니다. 어느 프로필을 적용했는지도 함께 돌려줍니다. */
export function parseAppliedConfig(raw: unknown, options: { profile?: ProfileName } = {}): AppliedConfig {
  const file = fileSchema.safeParse(raw);
  if (!file.success) {
    throw new ConfigError(problemsOf(file.error));
  }
  const name = options.profile ?? file.data.profile;
  const merged = mergeProfile(file.data.common, file.data.profiles[name]);
  const result = configSchema.safeParse(merged);
  if (!result.success) {
    throw new ConfigError(problemsOf(result.error));
  }
  return { profile: name, config: result.data };
}

/** 이미 읽은 YAML 내용(JS 값)을 검사하고 `profile`에 맞춰 합칩니다. */
export function parseConfig(raw: unknown, options: { profile?: ProfileName } = {}): DetectionConfig {
  return parseAppliedConfig(raw, options).config;
}

export interface LoadConfigOptions {
  /** 파일 경로. 없으면 `DETECTION_CONFIG_PATH`, 그것도 없으면 저장소의 `config/detection.yaml` */
  path?: string;
  /** 파일의 `profile` 대신 쓸 프로필(시험용) */
  profile?: ProfileName;
}

/** 설정 파일을 읽어 적용된 프로필 이름과 설정을 함께 돌려줍니다. */
export function loadAppliedConfig(options: LoadConfigOptions = {}): AppliedConfig {
  const path = options.path ?? defaultConfigPath();
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ConfigError([{ key: "(파일)", reason: "설정 파일을 읽을 수 없음" }]);
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    throw new ConfigError([{ key: "(파일)", reason: "YAML 형식이 맞지 않음" }]);
  }
  return parseAppliedConfig(raw, options.profile ? { profile: options.profile } : {});
}

export function loadConfig(options: LoadConfigOptions = {}): DetectionConfig {
  return loadAppliedConfig(options).config;
}

/**
 * 프로그램을 켤 때 부릅니다. 설정이 틀리면 어느 키가 문제인지 로그에 남기고 그대로 던지므로, 부르는 쪽은 잡지 않고 종료합니다.
 * 적용된 프로필 이름도 함께 돌려줍니다(설정값 조회 #198). 파일은 한 번만 읽으므로 이름과 값이 어긋나지 않습니다.
 * (Discord 운영 알림은 #80이 이 자리에 더합니다.)
 */
export function loadAppliedConfigForStartup(logger: Pick<Logger, "error">, options: LoadConfigOptions = {}): AppliedConfig {
  try {
    return loadAppliedConfig(options);
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error("설정 파일 검사에 실패해 기동을 멈춤", { keys: error.keys, problems: error.problems });
    }
    throw error;
  }
}

/** `loadAppliedConfigForStartup`에서 값만 돌려줍니다. */
export function loadConfigForStartup(
  logger: Pick<Logger, "error">,
  options: LoadConfigOptions = {},
): DetectionConfig {
  return loadAppliedConfigForStartup(logger, options).config;
}

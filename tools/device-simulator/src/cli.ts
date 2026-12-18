import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs, parseEnv } from "node:util";
import { LyingRule } from "@ai-care/contracts";
import { runActivityBatches, type ActivityProfileName } from "./activity.js";
import { createApiClient, type FetchLike } from "./api.js";
import { DEFAULT_ACTIVITY_HOURS, DEFAULT_API_PORT, DEFAULT_MAX_SECONDS, MAX_ACTIVITY_HOURS, DEFAULT_STREAM_FPS, HEARTBEAT_INTERVAL_SEC, SIMULATOR_DEVICE_ID, SIMULATOR_PHONE_ID, SIMULATOR_PHONE_TOKEN_ID, SIMULATOR_TOKEN_ID } from "./defaults.js";
import { SimulatorError } from "./errors.js";
import type { HeartbeatStatus } from "./events.js";
import { openDeviceLink, realtimeUrl, type DeviceLink, type SocketFactory, type SocketLike } from "./realtime.js";
import { HELP_SCENARIOS, isHelpScenarioName, runHelpRequestScenario } from "./help-request.js";
import { createPhoneApiClient } from "./phone-api.js";
import { isScenarioName, runFallScenario, runHeartbeats, runHeartbeatsForDevices, runLongLying, SCENARIOS, systemClock } from "./scenarios.js";
import { ACTIVITY_SEED_DEVICES, conflictingOptions, SEED_DEVICES } from "./seed-devices.js";
import { chooseConfigVersion } from "./config-version.js";
import { resolveDeviceToken, resolveRecipientPhoneToken } from "./token.js";

// 감지 앱 없이 이벤트를 보내는 시뮬레이터 명령줄 (이슈 #92, 명세 02 F-OPS-08).
//   fall       낙상 각본: 낙상 감지 이벤트 → 사건 모드 좌표 → 재확인 좌표
//   long-lying 장시간 누움 감지 이벤트 (서버는 #174 전까지 503)
//   heartbeat  heartbeat만 보냄 (`--all-seed-devices`면 시드 기기 3대 모두)
//   activity   활동 요약(지난 몇 시간분)을 보냄. 기본은 시드의 안방·거실 기기 (#380)
//   help-request 도움 요청 각본(대상자 폰 토큰으로 `POST /help-requests`): call(5초 뒤 119), cancel(5초 안에 취소) (#170)
//   scenarios  각본 목록
// 기기 토큰은 `--token` 또는 환경변수 `DEVICE_TOKEN`으로 받습니다. 둘 다 없고 접속 주소가 이 컴퓨터(localhost)이면
// `AUTH_JWT_SECRET`으로 시드의 시뮬레이터 기기 토큰을 직접 만듭니다. 토큰 값은 출력하지 않습니다.

const USAGE = `사용법:
  simulate fall [--scenario lying|recover|cut] [옵션]  낙상 감지 → 사건 모드 좌표 → 재확인 좌표
  simulate long-lying [--rule 기준]                  장시간 누움 감지 이벤트 (${LyingRule.options.join("|")}, 기본 FLOOR)
  simulate heartbeat [--count N] [--interval 초]    heartbeat만 보냄 (--count 0은 Ctrl+C까지)
  simulate heartbeat --status low-battery|high-temp  배터리·온도 경고 값으로 보냄
  simulate heartbeat --status cut [--count N]        N번 보내고 멈춰 "끊김"을 만듦
  simulate heartbeat --all-seed-devices [옵션]      시드 기기 3대(안방·거실·시뮬레이터) 모두에 heartbeat. 시연 중 홈이 "정상"으로 보이게 함
  simulate activity [--hours N]                      지난 N시간분(기본 ${DEFAULT_ACTIVITY_HOURS}) 활동 요약. 기본은 시드 기기 안방·거실 두 대.
                                                     --device-id·--token을 주면 그 기기 하나만 보냄. 다시 보내도 서버에 한 번만 남음
  simulate help-request [--scenario call|cancel]    도움 요청(대상자 폰 토큰). call은 요청 뒤 5초에 119, cancel은 5초 안에 취소
  simulate scenarios                                 각본 목록

옵션:
  --api-url <주소>       API 서버 주소 (기본 http://localhost:${DEFAULT_API_PORT}, 환경변수 API_PORT를 따름)
  --device-id <ID>       기기 ID (기본: 시드의 시뮬레이터 기기)
  --token-id <값>        로컬 토큰의 jti (기본: 시드의 시뮬레이터 기기 토큰 ID)
  --all-seed-devices     heartbeat 전용. 시드 기기 3대에 각자 로컬 토큰으로 보냄(--token·--device-id·--token-id와 같이 쓸 수 없음)
  --token <값>           기기 토큰(help-request는 대상자 폰 토큰). 환경변수 DEVICE_TOKEN(help-request는 RECIPIENT_PHONE_TOKEN)으로도 받음. 쉘 기록에 남으니 환경변수를 권장합니다
  --phone-id <ID>        help-request 전용. 대상자 폰 ID (기본: 시드의 시뮬레이터 대상자 폰)
  --fps <수>             사건 모드 좌표 빈도 (기본 ${DEFAULT_STREAM_FPS})
  --max-seconds <초>     사건 모드가 끝나지 않을 때 멈출 시간 (기본 ${DEFAULT_MAX_SECONDS})
  --no-realtime          WebSocket 없이 낙상 이벤트만 보냄
  --config-version <값>  이벤트의 설정 버전. 없으면 서버(GET /devices/{id}/config)에서 받은 값
  --help                 이 도움말`;

/** `infra/local/.env`, `.env.example`에서 필요한 값만 읽습니다. 이미 있는 환경변수가 가장 앞서고, 그다음이 `.env`입니다. */
function readLocalEnv(keys: readonly string[]): Record<string, string | undefined> {
  const found: Record<string, string | undefined> = {};
  for (const key of keys) {
    found[key] = process.env[key];
  }
  for (const name of [".env", ".env.example"]) {
    const file = fileURLToPath(new URL(`../../../infra/local/${name}`, import.meta.url));
    if (!existsSync(file)) {
      continue;
    }
    const values = parseEnv(readFileSync(file, "utf8"));
    for (const key of keys) {
      found[key] ||= values[key];
    }
  }
  return found;
}

const realFetch: FetchLike = async (input, init) => {
  const response = await fetch(input, init);
  return { status: response.status, text: () => response.text() };
};

const realSocket: SocketFactory = (url) => new WebSocket(url) as unknown as SocketLike;

function parseCommandLine(args: string[]) {
  return parseArgs({
    args,
    options: {
      scenario: { type: "string" },
      rule: { type: "string", default: "FLOOR" },
      status: { type: "string", default: "normal" },
      "api-url": { type: "string" },
      "device-id": { type: "string" },
      "token-id": { type: "string" },
      "phone-id": { type: "string" },
      "all-seed-devices": { type: "boolean", default: false },
      token: { type: "string" },
      fps: { type: "string" },
      "max-seconds": { type: "string" },
      count: { type: "string", default: "1" },
      hours: { type: "string", default: String(DEFAULT_ACTIVITY_HOURS) },
      interval: { type: "string", default: String(HEARTBEAT_INTERVAL_SEC) },
      "no-realtime": { type: "boolean", default: false },
      "config-version": { type: "string" },
      help: { type: "boolean", default: false },
    },
    strict: true,
  }).values;
}

function numberOption(name: string, raw: string | undefined, fallback: number, min: number): number {
  if (raw === undefined) {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) {
    throw new SimulatorError(`--${name} 값을 확인해 주세요 (${min} 이상의 숫자)`);
  }
  return value;
}

/** `simulate activity`에 기기를 정하는 옵션을 준 경우: 그 기기 하나에 서 있음·앉음·누움·화면에 없음이 모두 든 모양을 보냅니다. */
function singleActivityTarget(values: ReturnType<typeof parseCommandLine>, env: Record<string, string | undefined>, apiUrl: string) {
  const deviceId = values["device-id"] ?? SIMULATOR_DEVICE_ID;
  const token = resolveDeviceToken({
    tokenArgument: values.token,
    tokenEnvironment: env.DEVICE_TOKEN,
    secret: env.AUTH_JWT_SECRET,
    apiUrl,
    deviceId,
    tokenId: values["token-id"] ?? SIMULATOR_TOKEN_ID,
  });
  const profile: ActivityProfileName = "mixed";
  return { label: `기기 ${deviceId}`, profile, api: createApiClient({ baseUrl: apiUrl, deviceId, token: token.token, fetch: realFetch }) };
}

async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "help") {
    console.log(USAGE);
    return 0;
  }
  if (command === "scenarios") {
    for (const scenario of Object.values(SCENARIOS)) {
      console.log(`fall --scenario ${scenario.name}  ${scenario.title}`);
    }
    for (const scenario of Object.values(HELP_SCENARIOS)) {
      console.log(`help-request --scenario ${scenario.name}  ${scenario.title}`);
    }
    return 0;
  }
  if (command !== "fall" && command !== "long-lying" && command !== "heartbeat" && command !== "activity" && command !== "help-request") {
    console.error(`알 수 없는 명령입니다: ${command}\n\n${USAGE}`);
    return 2;
  }

  let values: ReturnType<typeof parseCommandLine>;
  try {
    values = parseCommandLine(rest);
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : "인자를 읽지 못했습니다"}\n\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  const env = readLocalEnv(["AUTH_JWT_SECRET", "API_PORT", "DEVICE_TOKEN", "RECIPIENT_PHONE_TOKEN"]);
  const apiUrl = values["api-url"] ?? `http://localhost:${env.API_PORT ?? DEFAULT_API_PORT}`;

  const abort = new AbortController();
  process.once("SIGINT", () => abort.abort());
  const log = (line: string) => console.log(line);
  const clock = systemClock;

  if (command === "help-request") {
    // 도움 요청은 기기 이벤트가 아니라 대상자 폰 토큰으로 보냅니다(02 F-OPS-08 표, 06장 3-1). 기기 옵션과 같이 줄 수 없습니다.
    const conflicts = [...conflictingOptions(values), ...(values["all-seed-devices"] ? ["--all-seed-devices"] : [])];
    if (conflicts.length > 0) {
      console.error(`help-request는 ${conflicts.join(", ")}를 쓰지 않습니다(대상자 폰 토큰을 씁니다)\n\n${USAGE}`);
      return 2;
    }
    const name = values.scenario ?? "call";
    if (!isHelpScenarioName(name)) {
      console.error(`알 수 없는 각본입니다: ${name}. 목록: ${Object.keys(HELP_SCENARIOS).join(", ")}`);
      return 2;
    }
    const phoneId = values["phone-id"] ?? SIMULATOR_PHONE_ID;
    const resolved = resolveRecipientPhoneToken({
      tokenArgument: values.token,
      tokenEnvironment: env.RECIPIENT_PHONE_TOKEN,
      secret: env.AUTH_JWT_SECRET,
      apiUrl,
      recipientDeviceId: phoneId,
      tokenId: SIMULATOR_PHONE_TOKEN_ID,
    });
    const scenario = HELP_SCENARIOS[name];
    log(`각본 "${scenario.name}": ${scenario.title}`);
    log(`${apiUrl} · 대상자 폰 ${phoneId} · 토큰 ${resolved.source === "LOCAL_SIGNED" ? "로컬에서 만듦" : "받은 값 사용"}`);
    const api = createPhoneApiClient({ baseUrl: apiUrl, token: resolved.token, fetch: realFetch });
    const result = await runHelpRequestScenario({ api, clock, log, signal: abort.signal }, { scenario });
    log(`끝: 사건 ${result.incidentId ?? "없음"}, 결과 ${result.outcome}`);
    return result.outcome === "REJECTED" ? 1 : 0;
  }

  if (command === "activity") {
    const hours = numberOption("hours", values.hours, DEFAULT_ACTIVITY_HOURS, 1);
    if (!Number.isInteger(hours) || hours > MAX_ACTIVITY_HOURS) {
      throw new SimulatorError(`--hours 값을 확인해 주세요 (1~${MAX_ACTIVITY_HOURS}의 정수)`);
    }
    if (values["all-seed-devices"]) {
      console.error(`activity는 기본으로 시드 기기에 보내므로 --all-seed-devices를 쓰지 않습니다\n\n${USAGE}`);
      return 2;
    }
    // 기기를 정하는 옵션이 없으면 시드의 안방·거실 두 대에 각자 로컬 토큰으로 보냅니다(카메라 위치가 둘로 보이게).
    const isSingle = conflictingOptions(values).length > 0 || Boolean(env.DEVICE_TOKEN);
    const targets = isSingle
      ? [singleActivityTarget(values, env, apiUrl)]
      : ACTIVITY_SEED_DEVICES.map((device) => {
          const token = resolveDeviceToken({ tokenArgument: undefined, tokenEnvironment: undefined, secret: env.AUTH_JWT_SECRET, apiUrl, deviceId: device.deviceId, tokenId: device.tokenId });
          return { label: device.label, profile: device.profile, api: createApiClient({ baseUrl: apiUrl, deviceId: device.deviceId, token: token.token, fetch: realFetch }) };
        });
    log(`활동 요약 지난 ${hours}시간분을 ${apiUrl}로 보냅니다 (${targets.map((target) => target.label).join("·")}, 토큰은 ${isSingle ? "받은 값 또는 로컬" : "로컬"}에서)`);
    const { configVersion } = await chooseConfigVersion(targets[0]!.api, values["config-version"], log);
    const result = await runActivityBatches({ clock, log, signal: abort.signal }, targets, { hours, configVersion });
    log(`끝: 보냄 ${result.sent}개, 실패 ${result.failed}개`);
    return result.failed > 0 ? 1 : 0;
  }

  // `cut`은 정상 값으로 정해진 횟수만 보내고 멈추는 것이라, 보내는 값은 정상과 같습니다.
  const statusName = values.status as string;
  if (!["normal", "low-battery", "high-temp", "cut"].includes(statusName)) {
    console.error(`알 수 없는 상태입니다: ${statusName}. 목록: normal, low-battery, high-temp, cut`);
    return 2;
  }
  const status: HeartbeatStatus = statusName === "cut" ? "normal" : (statusName as HeartbeatStatus);
  const count = numberOption("count", values.count, 1, 0);
  if (command === "heartbeat" && statusName === "cut" && count === 0) {
    console.error("--status cut은 보낸 뒤 멈춰야 하므로 --count를 1 이상으로 주세요");
    return 2;
  }
  const logCut = () => {
    if (statusName === "cut") {
      log("heartbeat를 여기서 멈춥니다. 서버 설정의 `device.offline_threshold_sec`가 지나면 기기가 끊김으로 보입니다");
    }
  };

  if (values["all-seed-devices"]) {
    if (command !== "heartbeat") {
      console.error(`--all-seed-devices는 heartbeat 명령에서만 쓸 수 있습니다\n\n${USAGE}`);
      return 2;
    }
    const conflicts = conflictingOptions(values);
    if (conflicts.length > 0) {
      console.error(`--all-seed-devices는 ${conflicts.join(", ")}와 같이 쓸 수 없습니다(기기마다 로컬에서 토큰을 만듭니다)\n\n${USAGE}`);
      return 2;
    }
    // 환경변수 DEVICE_TOKEN은 기기 하나의 토큰이라 쓰지 않습니다. 접속 주소가 이 컴퓨터가 아니면 토큰을 만들지 못하고 멈춥니다.
    const targets = SEED_DEVICES.map((device) => {
      const token = resolveDeviceToken({ tokenArgument: undefined, tokenEnvironment: undefined, secret: env.AUTH_JWT_SECRET, apiUrl, deviceId: device.deviceId, tokenId: device.tokenId });
      return { label: device.label, api: createApiClient({ baseUrl: apiUrl, deviceId: device.deviceId, token: token.token, fetch: realFetch }) };
    });
    log(`heartbeat를 ${apiUrl}로 보냅니다 (시드 기기 ${SEED_DEVICES.map((device) => device.label).join("·")}, 토큰은 로컬에서 만듦)`);
    const { configVersion } = await chooseConfigVersion(targets[0]!.api, values["config-version"], log);
    const result = await runHeartbeatsForDevices(
      { clock, log, signal: abort.signal },
      targets,
      { count, intervalSec: numberOption("interval", values.interval, HEARTBEAT_INTERVAL_SEC, 1), status, configVersion },
    );
    logCut();
    return result.failed > 0 && result.sent === 0 ? 1 : 0;
  }

  const deviceId = values["device-id"] ?? SIMULATOR_DEVICE_ID;
  const resolved = resolveDeviceToken({
    tokenArgument: values.token,
    tokenEnvironment: env.DEVICE_TOKEN,
    secret: env.AUTH_JWT_SECRET,
    apiUrl,
    deviceId,
    tokenId: values["token-id"] ?? SIMULATOR_TOKEN_ID,
  });
  const api = createApiClient({ baseUrl: apiUrl, deviceId, token: resolved.token, fetch: realFetch });
  // 감지 앱처럼 서버의 지금 설정 버전을 이벤트에 싣습니다(#95). 아니면 낙상이 점수 불일치(119 보류)가 됩니다.
  const { configVersion } = await chooseConfigVersion(api, values["config-version"], log);

  if (command === "heartbeat") {
    log(`heartbeat를 ${apiUrl}로 보냅니다 (기기 ${deviceId}, 토큰 ${resolved.source === "LOCAL_SIGNED" ? "로컬에서 만듦" : "받은 값 사용"})`);
    const result = await runHeartbeats(
      { api, clock, log, signal: abort.signal },
      { count, intervalSec: numberOption("interval", values.interval, HEARTBEAT_INTERVAL_SEC, 1), status, configVersion },
    );
    logCut();
    return result.failed > 0 && result.sent === 0 ? 1 : 0;
  }

  if (command === "long-lying") {
    const rule = LyingRule.safeParse(values.rule);
    if (!rule.success) {
      console.error(`알 수 없는 누움 기준입니다: ${values.rule}. 목록: ${LyingRule.options.join(", ")}`);
      return 2;
    }
    const result = await runLongLying({ api, clock, log }, { rule: rule.data, configVersion });
    return result.isOk ? 0 : 1;
  }

  const scenarioName = values.scenario ?? "lying";
  if (!isScenarioName(scenarioName)) {
    console.error(`알 수 없는 각본입니다: ${scenarioName}. 목록: ${Object.keys(SCENARIOS).join(", ")}`);
    return 2;
  }
  const scenario = SCENARIOS[scenarioName];
  log(`각본 "${scenario.name}": ${scenario.title}`);
  log(`${apiUrl} · 기기 ${deviceId} · 토큰 ${resolved.source === "LOCAL_SIGNED" ? "로컬에서 만듦" : "받은 값 사용"}`);

  let link: DeviceLink | null = null;
  if (!values["no-realtime"]) {
    link = await openDeviceLink({ url: realtimeUrl(apiUrl), token: resolved.token, factory: realSocket, now: () => clock.now() });
    log("실시간 연결과 인증을 마쳤습니다");
  }
  const result = await runFallScenario(
    { api, link, clock, log, signal: abort.signal },
    {
      deviceId,
      scenario,
      fps: numberOption("fps", values.fps, DEFAULT_STREAM_FPS, 1),
      maxSeconds: numberOption("max-seconds", values["max-seconds"], DEFAULT_MAX_SECONDS, 1),
      configVersion,
    },
  );
  log(`끝: 사건 ${result.incidentId}, 좌표 ${result.framesSent}개, 재확인 요청 ${result.recheckRequestsSeen}번, 이유 ${result.stopReason}`);
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  // 토큰·서명 키는 어떤 오류 문장에도 넣지 않습니다. 시뮬레이터가 만든 오류만 문장을 그대로 보이고, 나머지는 이름만 알립니다.
  console.error(error instanceof SimulatorError ? error.message : `시뮬레이터가 멈췄습니다 (${error instanceof Error ? error.name : "UNKNOWN"})`);
  process.exitCode = 1;
}

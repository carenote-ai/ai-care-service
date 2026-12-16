import type { LyingRule, PostureSummary } from "@ai-care/contracts";
import type { ApiClient, EventResult } from "./api.js";
import { DEFAULT_MAX_SECONDS, DEFAULT_STATE_CHECK_SEC, DEFAULT_STREAM_FPS } from "./defaults.js";
import { SimulatorError } from "./errors.js";
import { buildFallEvent, buildHeartbeatEvent, buildLyingEvent, type HeartbeatStatus } from "./events.js";
import { blendSkeleton, skeletonOf, toLandmarks } from "./pose.js";
import type { DeviceLink, ServerMessage } from "./realtime.js";

// 낙상 각본: 감지 앱 없이 "낙상 감지 → 사건 모드 좌표 → (서버가 재확인을 요청하면) 재확인 좌표"를 흉내 냅니다.
//   1) WebSocket으로 연결해 `AUTH`를 보냅니다(서버가 보내는 `RECHECK_REQUEST`를 놓치지 않으려고 낙상 이벤트보다 먼저).
//   2) heartbeat 한 번(정상). 서버가 아직 받지 않으면(503) 경고만 남기고 이어 갑니다.
//   3) `FALL_DETECTED`를 보냅니다. 응답의 사건 ID로 사건 모드를 시작하고, `INCIDENT_MODE_START`를 받아도 같게 시작합니다.
//   4) 사건 모드 동안 `SKELETON_FRAME`을 초당 `fps`번 보냅니다. `RECHECK_REQUEST`를 받으면 그 `recheckRequestId`를 싣고
//      카메라별 순번을 1부터 다시 셉니다(명세 03 F-DET-07 "재확인 좌표의 검사").
//   5) `INCIDENT_MODE_STOP`을 받으면 끝납니다. 서버가 아직 이 지시를 보내지 않으므로(보내는 쪽은 #134),
//      `GET /devices/{deviceId}/state`를 몇 초마다 물어 사건 모드가 끝났으면(119·조치·회복) 스스로 끝냅니다.

export type ScenarioName = "lying" | "recover" | "cut";

export interface Scenario {
  name: ScenarioName;
  title: string;
  /** 재확인 요청을 받은 뒤의 모습 */
  afterRecheck: "STAY_LYING" | "RECOVER" | "CUT";
}

export const SCENARIOS: Record<ScenarioName, Scenario> = {
  lying: { name: "lying", title: "누움 유지: 낙상 뒤 계속 누워 있고, 재확인 때도 일어나지 않음 (위험 지속 → 119 모의)", afterRecheck: "STAY_LYING" },
  recover: { name: "recover", title: "회복: 낙상 뒤 누워 있다가 재확인 요청이 오면 일어나 앉음 (회복 → 회복 확인 대기)", afterRecheck: "RECOVER" },
  cut: { name: "cut", title: "끊김: 낙상 뒤 누워 있다가 재확인 요청이 오면 실시간 연결을 끊고 좌표를 더 보내지 않음 (판정 불가)", afterRecheck: "CUT" },
};

export function isScenarioName(value: string): value is ScenarioName {
  return Object.hasOwn(SCENARIOS, value);
}

/** 시각과 기다림. 시험은 빨리 감기로 바꿉니다. */
export interface Clock {
  now(): Date;
  sleep(ms: number): Promise<void>;
}

export const systemClock: Clock = {
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export type StopReason = "INCIDENT_MODE_STOP" | "INCIDENT_ENDED" | "TIME_LIMIT" | "ABORTED" | "DISCONNECTED" | "EVENT_ONLY";

export interface RunDeps {
  api: ApiClient;
  /** WebSocket을 열고 인증을 마친 연결. 쓰지 않는 실행(`--no-realtime`)은 null */
  link: DeviceLink | null;
  clock: Clock;
  log: (line: string) => void;
  signal?: AbortSignal | undefined;
}

export interface FallRunOptions {
  deviceId: string;
  scenario: Scenario;
  fps?: number;
  maxSeconds?: number;
  /** 사건 모드가 끝났는지 서버에 묻는 간격(초). 기본 `DEFAULT_STATE_CHECK_SEC` */
  stateCheckSec?: number;
  configVersion?: string | undefined;
}

export interface FallRunResult {
  incidentId: string;
  merged: boolean;
  framesSent: number;
  recheckRequestsSeen: number;
  stopReason: StopReason;
}

export class ScenarioError extends SimulatorError {}

/** 일어나 앉는 데 걸리는 시간(ms). 이 동안 몸이 누운 모양에서 앉은 모양으로 바뀝니다. */
const RISE_MS = 2000;
/** 숨쉬기 폭(화면 비율). 어깨·머리만 흔들어 엉덩이 이동량에는 잡히지 않습니다. */
const BREATH_AMPLITUDE = 0.002;

const failureText = (result: EventResult) => `HTTP ${result.status}${result.errorCode ? `, ${result.errorCode}` : ""}`;

interface RunState {
  stop: StopReason | null;
  incidentId: string | null;
  recheck: { id: string; startedAtMs: number } | null;
  seq: number;
  framesSent: number;
  recheckRequestsSeen: number;
  /** "끊김" 각본이 일부러 연결을 끊은 뒤. 좌표를 보내지 않고 사건이 끝나는지만 묻습니다 */
  isCut: boolean;
}

export async function runFallScenario(deps: RunDeps, options: FallRunOptions): Promise<FallRunResult> {
  const { api, link, clock, log } = deps;
  const fps = options.fps ?? DEFAULT_STREAM_FPS;
  const frameMs = 1000 / fps;
  const maxSeconds = options.maxSeconds ?? DEFAULT_MAX_SECONDS;
  const stateCheckMs = (options.stateCheckSec ?? DEFAULT_STATE_CHECK_SEC) * 1000;
  const state: RunState = { stop: null, incidentId: null, recheck: null, seq: 0, framesSent: 0, recheckRequestsSeen: 0, isCut: false };

  const startMode = (id: string, via: string) => {
    if (state.incidentId !== id) {
      state.incidentId = id;
      state.recheck = null;
      state.seq = 0;
      log(`사건 모드 시작 (${via}) 사건 ${id}`);
    }
  };

  link?.onMessage((message: ServerMessage) => {
    if (message.type === "INCIDENT_MODE_START") {
      startMode(message.payload.incidentId, "INCIDENT_MODE_START");
    } else if (message.type === "INCIDENT_MODE_STOP") {
      if (state.incidentId === message.payload.incidentId) {
        state.stop = "INCIDENT_MODE_STOP";
      }
    } else if (message.type === "RECHECK_REQUEST") {
      startMode(message.payload.incidentId, "RECHECK_REQUEST");
      state.recheck = { id: message.payload.recheckRequestId, startedAtMs: clock.now().getTime() };
      state.seq = 0; // 순번은 카메라별로, 새 요청 번호마다 처음부터 셉니다.
      state.recheckRequestsSeen += 1;
      const reaction = { STAY_LYING: "계속 누워 있음", RECOVER: "일어나 앉음", CUT: "실시간 연결을 끊음" }[options.scenario.afterRecheck];
      log(`재확인 요청을 받음 (${reaction})`);
      if (options.scenario.afterRecheck === "CUT") {
        state.isCut = true;
        link.close();
      }
    }
  });
  void link?.closed.then(() => {
    if (!state.isCut) {
      state.stop ??= "DISCONNECTED";
    }
  });
  deps.signal?.addEventListener("abort", () => {
    state.stop ??= "ABORTED";
  });

  // 2) heartbeat (정상). 서버가 아직 받지 않아도 시연은 이어 갑니다.
  const heartbeat = await api.postEvent(buildHeartbeatEvent({ now: clock.now(), isWsConnected: link !== null, configVersion: options.configVersion }));
  log(heartbeat.isOk ? "heartbeat를 보냄 (정상)" : `heartbeat를 서버가 받지 않음 (${failureText(heartbeat)}). 계속합니다`);

  // 3) 낙상 감지
  const fall = await api.postEvent(buildFallEvent({ now: clock.now(), configVersion: options.configVersion }));
  if (!fall.isOk || !fall.incident) {
    link?.close();
    throw new ScenarioError(`낙상 이벤트를 보내지 못했습니다 (${failureText(fall)})`);
  }
  log(`낙상 이벤트를 보냄 (HTTP ${fall.status}) 사건 ${fall.incident.incidentId}${fall.incident.merged ? " (진행 중인 사건에 합쳐짐)" : ""}`);
  if (fall.incident.incidentMode) {
    startMode(fall.incident.incidentId, "이벤트 응답");
  }

  if (!link) {
    // 실시간 연결 없이 이벤트만 보내는 실행(`--no-realtime`): 좌표를 보내지 않고 끝냅니다.
    log("실시간 연결 없이 이벤트만 보내고 끝냅니다");
    return { incidentId: fall.incident.incidentId, merged: fall.incident.merged, framesSent: 0, recheckRequestsSeen: 0, stopReason: "EVENT_ONLY" };
  }

  // 4) 사건 모드 좌표
  const startedAtMs = clock.now().getTime();
  const lying = skeletonOf("LYING");
  const sitting = skeletonOf("SITTING");
  let lastStateCheckMs = startedAtMs;
  let isStateCheckFailureLogged = false;
  let endedState: { incidentMode: boolean; incidentId: string | null } | null = null;
  while (!state.stop) {
    const nowMs = clock.now().getTime();
    if (nowMs - startedAtMs >= maxSeconds * 1000) {
      state.stop = "TIME_LIMIT";
      break;
    }
    if (state.incidentId && nowMs - lastStateCheckMs >= stateCheckMs) {
      lastStateCheckMs = nowMs;
      // 서버 판정은 `INCIDENT_MODE_STOP`을 보낼 때와 같습니다. 묻지 못하면 좌표를 계속 보내고 `--max-seconds`로 끝납니다.
      const checked = await api.getDeviceState().catch(() => null);
      if (checked?.isOk && checked.incidentMode !== null) {
        if (!checked.incidentMode || checked.incidentId !== state.incidentId) {
          endedState = { incidentMode: checked.incidentMode, incidentId: checked.incidentId };
          state.stop ??= "INCIDENT_ENDED";
          break;
        }
      } else if (!isStateCheckFailureLogged) {
        isStateCheckFailureLogged = true;
        log(`사건 모드 상태를 묻지 못함 (${checked ? `HTTP ${checked.status}${checked.errorCode ? `, ${checked.errorCode}` : ""}` : "연결 실패"}). 좌표를 계속 보냅니다`);
      }
    }
    if (state.incidentId && !state.isCut) {
      const rise = options.scenario.afterRecheck === "RECOVER" && state.recheck ? Math.min(1, (nowMs - state.recheck.startedAtMs) / RISE_MS) : 0;
      const posture: PostureSummary = rise >= 1 ? "SIT_OR_STAND" : "LYING";
      state.seq += 1;
      link.send("SKELETON_FRAME", {
        incidentId: state.incidentId,
        deviceId: options.deviceId,
        posture,
        lm: toLandmarks(blendSkeleton(lying, sitting, rise), { breath: Math.sin(state.framesSent / 3) * BREATH_AMPLITUDE }),
        recheckRequestId: state.recheck?.id ?? null,
        seq: state.seq,
      });
      state.framesSent += 1;
    }
    await clock.sleep(frameMs);
  }

  link?.close();
  const stopReason: StopReason = state.stop;
  log(
    stopReason === "INCIDENT_MODE_STOP"
      ? "사건 모드가 끝나 시뮬레이터를 멈춥니다"
      : stopReason === "INCIDENT_ENDED"
        ? `사건 ${state.incidentId ?? fall.incident.incidentId}: 서버가 사건 모드를 끝냈다고 답해(${endedState?.incidentMode ? `다른 사건 ${endedState.incidentId ?? "없음"}이 사건 모드` : "사건 모드 아님"}) 시뮬레이터를 멈춥니다 (이유 INCIDENT_ENDED)`
        : stopReason === "TIME_LIMIT"
        ? `사건 모드가 ${maxSeconds}초 안에 끝나지 않아 멈춥니다`
        : stopReason === "DISCONNECTED"
          ? "실시간 연결이 끊겨 멈춥니다"
          : "멈춤 신호를 받아 멈춥니다",
  );
  return {
    incidentId: state.incidentId ?? fall.incident.incidentId,
    merged: fall.incident.merged,
    framesSent: state.framesSent,
    recheckRequestsSeen: state.recheckRequestsSeen,
    stopReason,
  };
}

/**
 * 여러 기기가 각자 heartbeat를 같은 주기로 동시에 보냅니다(`--all-seed-devices`, 이슈 #297). 한 기기가 실패해도 나머지는 계속 보냅니다.
 * 로그 줄 앞에 `[기기 이름] `을 붙이고, 보낸 횟수와 실패 횟수는 기기 전체의 합입니다.
 */
export async function runHeartbeatsForDevices(
  deps: Pick<RunDeps, "clock" | "log" | "signal">,
  devices: ReadonlyArray<{ label: string; api: RunDeps["api"] }>,
  options: { count: number; intervalSec: number; status?: HeartbeatStatus | undefined; configVersion?: string | undefined },
): Promise<{ sent: number; failed: number }> {
  const results = await Promise.all(
    devices.map((device) => runHeartbeats({ ...deps, api: device.api, log: (line) => deps.log(`[${device.label}] ${line}`) }, options)),
  );
  return { sent: results.reduce((sum, r) => sum + r.sent, 0), failed: results.reduce((sum, r) => sum + r.failed, 0) };
}

/** heartbeat만 보냅니다(기기가 켜져 있다는 신호). `count`가 0이면 멈춤 신호까지 계속 보냅니다. */
export async function runHeartbeats(
  deps: Pick<RunDeps, "api" | "clock" | "log" | "signal">,
  options: { count: number; intervalSec: number; status?: HeartbeatStatus | undefined; configVersion?: string | undefined },
): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  while ((options.count === 0 || sent + failed < options.count) && !deps.signal?.aborted) {
    const result = await deps.api.postEvent(buildHeartbeatEvent({ now: deps.clock.now(), isWsConnected: false, status: options.status, configVersion: options.configVersion }));
    if (result.isOk) {
      sent += 1;
      deps.log(`heartbeat를 보냄 (HTTP ${result.status})`);
    } else {
      failed += 1;
      deps.log(`heartbeat를 서버가 받지 않음 (${failureText(result)})`);
    }
    if (options.count === 0 || sent + failed < options.count) {
      await deps.clock.sleep(options.intervalSec * 1000);
    }
  }
  return { sent, failed };
}

/** 장시간 누움 감지 이벤트를 한 번 보냅니다. 서버가 처리(#174) 전이라 503이면 그 사실을 알립니다. */
export async function runLongLying(
  deps: Pick<RunDeps, "api" | "clock" | "log">,
  options: { rule: LyingRule; configVersion?: string | undefined },
): Promise<EventResult> {
  const result = await deps.api.postEvent(buildLyingEvent({ now: deps.clock.now(), rule: options.rule, configVersion: options.configVersion }));
  if (result.isOk) {
    deps.log(`장시간 누움 이벤트를 보냄 (HTTP ${result.status}, 기준 ${options.rule})${result.incident ? ` 사건 ${result.incident.incidentId}` : ""}`);
  } else {
    const hint = result.errorCode === "SERVICE_NOT_READY" ? ". 서버가 아직 누움 이벤트를 처리하지 않습니다(#174)" : "";
    deps.log(`장시간 누움 이벤트를 서버가 받지 않음 (${failureText(result)})${hint}`);
  }
  return result;
}

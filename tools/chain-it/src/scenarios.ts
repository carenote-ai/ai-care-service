import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { join } from "node:path";
import type pg from "pg";
import { OFFLINE_TIMINGS } from "./config.js";
import { EXPECTED_P0_PATHS } from "./expected-paths.js";
import { checkPaths } from "./swagger.js";
import { compareChainTraces, type ChainTrace } from "./shadow-compare.js";
import { formatTimeline, type IncidentEventRow, type IncidentSnapshot } from "./timeline.js";
import { messagesWithTraceInFile } from "./trace-logs.js";

// 각본별 통합 시험 (이슈 #110 할 일 1). 각본은 시뮬레이터 명령(`@ai-care/device-simulator`)을 그대로 돌리고,
// 결과는 시험 DB를 읽어 판정합니다. 기능 코드는 부르지 않습니다(이 시험은 기능을 새로 만들지 않음).
// 활동 요약 각본(#117)은 `activity.ts`에 있고, `main.ts`가 이 목록 뒤에 붙여 같은 틀(준비, 실행, 실패 출력)로 돌립니다.

export interface ScenarioContext {
  db: pg.Pool;
  repoRoot: string;
  apiUrl: string;
  env: NodeJS.ProcessEnv;
  logDir: string;
  seed: SeedTarget;
}

/** 시드의 시뮬레이터 기기와 그 대상자의 1·2차 담당자. 시드 ID를 코드에 다시 적지 않고 DB에서 읽습니다. */
export interface SeedTarget {
  deviceId: string;
  recipientId: string;
  firstUserId: string | null;
  secondUserId: string | null;
}

export interface ScenarioResult {
  isPassed: boolean;
  /** 확인한 것 한 줄씩 (✅·❌·⏳) */
  checks: string[];
  /** 실패했을 때 어느 단계에서 멈췄는지 보여 줄 사건 */
  incidentId?: string | null;
}

export interface Scenario {
  name: string;
  title: string;
  run(ctx: ScenarioContext): Promise<ScenarioResult>;
}

const SIMULATOR_DEVICE_TOKEN_ID = "seed-device-token-simulator";

export async function loadSeedTarget(db: pg.Pool): Promise<SeedTarget> {
  const device = await db.query<{ id: string; recipient_id: string }>("SELECT id, recipient_id FROM devices WHERE token_id = $1", [SIMULATOR_DEVICE_TOKEN_ID]);
  const row = device.rows[0];
  if (!row) {
    throw new Error("시드에 시뮬레이터 기기가 없습니다. 시드(backend/api/src/seed)가 바뀌었는지 보세요");
  }
  const assignees = await db.query<{ user_id: string; alert_priority: number }>(
    "SELECT user_id, alert_priority FROM recipient_assignments WHERE recipient_id = $1 AND alert_priority IS NOT NULL",
    [row.recipient_id],
  );
  return {
    deviceId: row.id,
    recipientId: row.recipient_id,
    firstUserId: assignees.rows.find((a) => a.alert_priority === 1)?.user_id ?? null,
    secondUserId: assignees.rows.find((a) => a.alert_priority === 2)?.user_id ?? null,
  };
}

/** 시뮬레이터 명령을 돌립니다. 출력은 각본별 로그 파일에 남깁니다. */
export function runSimulator(ctx: ScenarioContext, logName: string, args: readonly string[]): Promise<number> {
  const logFile = join(ctx.logDir, `simulator-${logName}.log`);
  const log = createWriteStream(logFile, { flags: "w" });
  const child = spawn("pnpm", ["--silent", "--filter", "@ai-care/device-simulator", "simulate", ...args, "--api-url", ctx.apiUrl], {
    cwd: ctx.repoRoot,
    env: ctx.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  return new Promise((resolve) => child.once("exit", (code) => resolve(code ?? 1)));
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 조건이 참이 될 때까지 기다립니다. 시간이 다 되면 마지막 값을 돌려줍니다. */
export async function waitFor<T>(read: () => Promise<T>, isDone: (value: T) => boolean, timeoutSec: number, intervalMs = 500): Promise<T> {
  const deadline = Date.now() + timeoutSec * 1000;
  let value = await read();
  while (!isDone(value) && Date.now() < deadline) {
    await sleep(intervalMs);
    value = await read();
  }
  return value;
}

export async function dbNow(db: pg.Pool): Promise<Date> {
  const result = await db.query<{ now: Date }>("SELECT now() AS now");
  return result.rows[0]!.now;
}

/** 시작 시각 뒤에 이 대상자에게 생긴 첫 사건 */
async function incidentSince(db: pg.Pool, recipientId: string, since: Date): Promise<IncidentSnapshot | null> {
  const result = await db.query(
    `SELECT id, status, current_step, timer_phase, timer_due_at, recheck_result, is_test, detected_at
       FROM incidents WHERE recipient_id = $1 AND created_at >= $2 ORDER BY created_at LIMIT 1`,
    [recipientId, since],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    status: row.status,
    currentStep: row.current_step,
    timerPhase: row.timer_phase,
    timerDueAt: row.timer_due_at,
    recheckResult: row.recheck_result,
    isTest: row.is_test,
    detectedAt: row.detected_at,
  };
}

export async function incidentEvents(db: pg.Pool, incidentId: string): Promise<IncidentEventRow[]> {
  const result = await db.query("SELECT kind, occurred_at, detail FROM incident_events WHERE incident_id = $1 ORDER BY occurred_at, created_at", [incidentId]);
  return result.rows.map((row) => ({ kind: row.kind, occurredAt: row.occurred_at, detail: row.detail }));
}

export async function describeIncident(db: pg.Pool, incidentId: string): Promise<string[]> {
  const result = await db.query("SELECT id, status, current_step, timer_phase, timer_due_at, recheck_result, is_test, detected_at FROM incidents WHERE id = $1", [incidentId]);
  const row = result.rows[0];
  if (!row) {
    return [`사건 ${incidentId}를 찾지 못했습니다`];
  }
  const snapshot: IncidentSnapshot = {
    id: row.id,
    status: row.status,
    currentStep: row.current_step,
    timerPhase: row.timer_phase,
    timerDueAt: row.timer_due_at,
    recheckResult: row.recheck_result,
    isTest: row.is_test,
    detectedAt: row.detected_at,
  };
  return formatTimeline(snapshot, await incidentEvents(db, incidentId));
}

async function emergencyCallOf(db: pg.Pool, incidentId: string): Promise<{ trigger: string; result: string | null } | null> {
  const result = await db.query<{ trigger: string; result: string | null }>("SELECT trigger, result FROM emergency_calls WHERE incident_id = $1", [incidentId]);
  return result.rows[0] ?? null;
}

export function mark(isOk: boolean, text: string): string {
  return `${isOk ? "✅" : "❌"} ${text}`;
}

/** 낙상 각본 하나를 돌리고, 사건이 원하는 상태가 될 때까지 기다립니다. 시뮬레이터는 사건이 끝나면 스스로 멈춥니다. */
async function runFall(ctx: ScenarioContext, scenario: "lying" | "recover", target: string, timeoutSec: number, onDetected?: (incident: IncidentSnapshot) => Promise<void>) {
  const since = await dbNow(ctx.db);
  const simulator = runSimulator(ctx, scenario, ["fall", "--scenario", scenario, "--max-seconds", String(timeoutSec)]);
  const first = await waitFor(() => incidentSince(ctx.db, ctx.seed.recipientId, since), (i) => i !== null, 20);
  if (first && onDetected) await onDetected(first);
  const incident = first ? await waitFor(() => incidentSince(ctx.db, ctx.seed.recipientId, since), (i) => i?.status === target, timeoutSec) : null;
  return { incident, simulator };
}

async function noIncident(simulator: Promise<number>): Promise<ScenarioResult> {
  const code = await simulator;
  return { isPassed: false, checks: [mark(false, `사건이 생기지 않았습니다(시뮬레이터 종료 코드 ${code}). 시뮬레이터 로그를 보세요`)] };
}

/** 사건의 추적 ID(`incidents.trace_id`). 사건을 만든 감지 이벤트 요청의 `traceId`입니다. */
async function traceIdOf(db: pg.Pool, incidentId: string): Promise<string | null> {
  const { rows } = await db.query<{ trace_id: string }>("SELECT trace_id FROM incidents WHERE id = $1", [incidentId]);
  return rows[0]?.trace_id ?? null;
}

/** 낙상 무응답 → 1차 → 2차 → 재확인(위험 지속) → 119(모의). 완료 조건 1·3 */
const lyingScenario: Scenario = {
  name: "lying",
  title: "낙상 무응답 → 119(모의)",
  async run(ctx) {
    const run = await runFall(ctx, "lying", "ESCALATED_119", 90);
    if (!run.incident) {
      return noIncident(run.simulator);
    }
    const incident = run.incident;
    // 119 접수는 상태가 바뀐 뒤 워커가 이어서 하므로 접수 행을 잠시 더 기다립니다.
    const call = await waitFor(() => emergencyCallOf(ctx.db, incident.id), (c) => c !== null, 15);
    const kinds = (await incidentEvents(ctx.db, incident.id)).map((e) => e.kind);
    await run.simulator;
    // 같은 사건의 추적 ID가 api 로그(감지 이벤트 요청)와 worker 로그(큐 메시지 처리)에 같은 값으로 남는지(F-OPS-03, #168 완료 조건 2)
    const traceId = await traceIdOf(ctx.db, incident.id);
    const apiTrace = traceId ? await messagesWithTraceInFile(join(ctx.logDir, "api.log"), traceId) : [];
    const workerTrace = traceId ? await messagesWithTraceInFile(join(ctx.logDir, "worker.log"), traceId) : [];
    const checks = [
      mark(incident.status === "ESCALATED_119", `사건 상태 ESCALATED_119 (지금 ${incident.status})`),
      mark(apiTrace.length > 0 && workerTrace.length > 0, `사건 추적 ID가 api·worker 로그에 같은 값으로 남음 (api ${apiTrace.length}줄, worker ${workerTrace.length}줄)`),
      mark(kinds.includes("RECHECK"), "재확인을 거침(사건 이력 RECHECK)"),
      mark(kinds.includes("ESCALATED_119"), "사건 이력에 ESCALATED_119"),
      mark(call?.trigger === "NO_RESPONSE", `119(모의) 접수 행, 이유 NO_RESPONSE (지금 ${call?.trigger ?? "없음"}, 결과 ${call?.result ?? "-"})`),
      mark(incident.isTest, "시뮬레이터로 만든 사건에 시험 표시(is_test)"),
    ];
    return { isPassed: checks.every((c) => c.startsWith("✅")), checks, incidentId: incident.id };
  },
};

/** 재확인 때 일어남 → 119 없이 RECOVERY_PENDING. 완료 조건 2·3 */
const recoverScenario: Scenario = {
  name: "recover",
  title: "회복 → RECOVERY_PENDING, 119 안 나감",
  async run(ctx) {
    const run = await runFall(ctx, "recover", "RECOVERY_PENDING", 60);
    if (!run.incident) {
      return noIncident(run.simulator);
    }
    const incident = run.incident;
    await run.simulator;
    // 재확인 시간이 다 지난 뒤에도 119가 나가지 않는지 봅니다.
    await sleep(3_000);
    const call = await emergencyCallOf(ctx.db, incident.id);
    const latest = await incidentSince(ctx.db, ctx.seed.recipientId, incident.detectedAt);
    const checks = [
      mark(latest?.status === "RECOVERY_PENDING", `사건 상태 RECOVERY_PENDING (지금 ${latest?.status ?? "없음"})`),
      mark(call === null, `119(모의) 접수 행 없음 (지금 ${call ? call.trigger : "없음"})`),
      mark(incident.isTest, "시뮬레이터로 만든 사건에 시험 표시(is_test)"),
    ];
    return { isPassed: checks.every((c) => c.startsWith("✅")), checks, incidentId: incident.id };
  },
};

async function offlineNotices(db: pg.Pool, recipientId: string, since: Date): Promise<Array<{ user_id: string | null }>> {
  const result = await db.query<{ user_id: string | null }>(
    "SELECT user_id FROM notifications WHERE type = 'DEVICE_OFFLINE' AND recipient_id = $1 AND created_at >= $2",
    [recipientId, since],
  );
  return result.rows;
}

/** heartbeat 한 번 뒤 멈춤 → 끊김 → 1차 담당자에게 알림 한 번. 완료 조건 4 */
const offlineScenario: Scenario = {
  name: "offline",
  title: "heartbeat 끊김 → 1차 담당자에게 알림 한 번",
  async run(ctx) {
    const since = await dbNow(ctx.db);
    const code = await runSimulator(ctx, "offline", ["heartbeat", "--status", "cut", "--count", "1"]);
    const readDevice = async () =>
      (await ctx.db.query<{ offline_since: Date | null; offline_notice_stage: string | null }>("SELECT offline_since, offline_notice_stage FROM devices WHERE id = $1", [ctx.seed.deviceId]))
        .rows[0];
    // 끊김 기준 + 워커가 켜진 뒤의 유예(같은 길이) + 점검 몇 번
    const waitSec = OFFLINE_TIMINGS.offline_threshold_sec * 2 + OFFLINE_TIMINGS.heartbeat_interval_sec * 5;
    const device = await waitFor(readDevice, (d) => d?.offline_notice_stage === "OFFLINE", waitSec);
    const notices = await waitFor(() => offlineNotices(ctx.db, ctx.seed.recipientId, since), (n) => n.length > 0, 10);
    // 점검이 몇 번 더 돌아도 같은 알림이 다시 나가지 않는지 봅니다.
    await sleep(OFFLINE_TIMINGS.heartbeat_interval_sec * 3 * 1000);
    const after = await offlineNotices(ctx.db, ctx.seed.recipientId, since);
    const toFirst = after.filter((n) => n.user_id === ctx.seed.firstUserId).length;
    const toOthers = after.length - toFirst;
    const checks = [
      mark(code === 0, `heartbeat 한 번 보냄 (시뮬레이터 종료 코드 ${code})`),
      mark(device?.offline_since !== null && device?.offline_since !== undefined, "기기가 끊김이 됨(devices.offline_since)"),
      mark(device?.offline_notice_stage === "OFFLINE", `끊김 알림 단계 OFFLINE (지금 ${device?.offline_notice_stage ?? "없음"})`),
      mark(ctx.seed.firstUserId !== null && toFirst === 1, `1차 담당자에게 DEVICE_OFFLINE 알림 ${toFirst}건 (1건이어야 함, 첫 확인 때 ${notices.length}건)`),
      mark(toOthers === 0, `1차 담당자 말고 다른 사람에게 간 끊김 알림 ${toOthers}건 (0건이어야 함)`),
    ];
    return { isPassed: checks.every((c) => c.startsWith("✅")), checks };
  },
};

/** 이 시각 뒤에 이 대상자에게 생긴 도움 요청 사건 하나와 그 119(모의) 접수 행 */
async function helpIncidentSince(db: pg.Pool, recipientId: string, since: Date) {
  const result = await db.query<{ id: string; status: string; close_method: string | null; is_test: boolean; trigger: string | null; accepted_at: Date | null }>(
    `SELECT i.id, i.status, i.close_method, i.is_test, c.trigger, c.accepted_at
       FROM incidents i LEFT JOIN emergency_calls c ON c.incident_id = i.id
      WHERE i.recipient_id = $1 AND i.type = 'HELP_REQUEST' AND i.created_at >= $2 ORDER BY i.created_at LIMIT 1`,
    [recipientId, since],
  );
  return result.rows[0] ?? null;
}

/** 도움 요청(대상자 폰 토큰, `POST /help-requests`) 뒤 5초 안에 취소 → 119 없이 DISMISSED·SELF_CONFIRM. #170 완료 조건 2 */
const helpCancelScenario: Scenario = {
  name: "help-cancel",
  title: "도움 요청 → 5초 안에 취소 → 119 없이 오탐(본인 확인)",
  async run(ctx) {
    const since = await dbNow(ctx.db);
    const code = await runSimulator(ctx, "help-cancel", ["help-request", "--scenario", "cancel"]);
    const incident = await waitFor(() => helpIncidentSince(ctx.db, ctx.seed.recipientId, since), (i) => i?.status === "DISMISSED", 10);
    // 취소 유예(5초)가 다 지난 뒤에도 119가 나가지 않는지 봅니다.
    await sleep(8_000);
    const after = incident ? await helpIncidentSince(ctx.db, ctx.seed.recipientId, since) : null;
    const checks = [
      mark(code === 0, `시뮬레이터가 대상자 폰 토큰으로 요청·취소함 (종료 코드 ${code})`),
      mark(after?.status === "DISMISSED" && after.close_method === "SELF_CONFIRM", `사건 DISMISSED·SELF_CONFIRM (지금 ${after?.status ?? "없음"}·${after?.close_method ?? "-"})`),
      mark(after !== null && after.trigger === null, `119(모의) 접수 행 없음 (지금 ${after?.trigger ?? "없음"})`),
    ];
    return { isPassed: checks.every((c) => c.startsWith("✅")), checks, incidentId: after?.id ?? null };
  },
};

/** 도움 요청 뒤 취소하지 않음 → 5초 뒤 서버가 119(모의)로, 사유 HELP_REQUEST. #170 완료 조건 1 */
const helpCallScenario: Scenario = {
  name: "help-call",
  title: "도움 요청 → 5초 뒤 119(모의), 사유 HELP_REQUEST",
  async run(ctx) {
    const since = await dbNow(ctx.db);
    const code = await runSimulator(ctx, "help-call", ["help-request", "--scenario", "call"]);
    const incident = await waitFor(() => helpIncidentSince(ctx.db, ctx.seed.recipientId, since), (i) => i?.accepted_at !== null && i?.accepted_at !== undefined, 30);
    const checks = [
      mark(code === 0, `시뮬레이터가 대상자 폰 토큰으로 요청하고 접수 결과를 봄 (종료 코드 ${code})`),
      mark(incident?.status === "ESCALATED_119", `사건 ESCALATED_119 (지금 ${incident?.status ?? "없음"})`),
      mark(incident?.trigger === "HELP_REQUEST", `119(모의) 접수 행, 사유 HELP_REQUEST (지금 ${incident?.trigger ?? "없음"})`),
      mark(incident?.accepted_at !== null && incident?.accepted_at !== undefined, "119(모의) 접수 완료(accepted_at)"),
    ];
    return { isPassed: checks.every((c) => c.startsWith("✅")), checks, incidentId: incident?.id ?? null };
  },
};

async function chainTraceOf(ctx: ScenarioContext, incident: IncidentSnapshot): Promise<ChainTrace> {
  const start = incident.detectedAt.getTime();
  const events = (await incidentEvents(ctx.db, incident.id)).map((e) => ({ kind: e.kind, offsetMs: e.occurredAt.getTime() - start }));
  const notices = await ctx.db.query<{ type: string; user_id: string | null; created_at: Date }>(
    "SELECT type, user_id, created_at FROM notifications WHERE incident_id = $1 ORDER BY created_at, id",
    [incident.id],
  );
  return { events, notices: notices.rows.map((n) => ({ type: n.type, userId: n.user_id, offsetMs: n.created_at.getTime() - start })) };
}

/** 섀도 판정 행이 있는 사건과 없는 사건의 1차 알림 시각과 체인 진행이 같다. #203 완료 조건 5 */
const shadowScenario: Scenario = {
  name: "shadow",
  title: "섀도 판정 행이 있어도 1차 알림 시각·체인 진행이 같음",
  async run(ctx) {
    const without = await runFall(ctx, "lying", "ESCALATED_119", 90);
    if (!without.incident) {
      return noIncident(without.simulator);
    }
    await without.simulator;
    // 사건이 생기자마자 판정 행을 넣습니다. 판정 Job이 체인보다 먼저 쓴 경우를 흉내 냅니다.
    const insertRow = async (incident: IncidentSnapshot) => {
      await ctx.db.query(
        "INSERT INTO shadow_predictions (incident_id, model_name, model_version, fall_prob, predicted_fall, predicted_at) VALUES ($1, 'chain-it', 'test', 0.91, true, now())",
        [incident.id],
      );
    };
    const withRow = await runFall(ctx, "lying", "ESCALATED_119", 90, insertRow);
    if (!withRow.incident) {
      return noIncident(withRow.simulator);
    }
    await withRow.simulator;
    const rows = await ctx.db.query<{ n: string }>("SELECT count(*) AS n FROM shadow_predictions WHERE incident_id = $1", [withRow.incident.id]);
    const problems = compareChainTraces(await chainTraceOf(ctx, without.incident), await chainTraceOf(ctx, withRow.incident));
    const checks = [
      mark(withRow.incident.id !== without.incident.id, "판정 행 있는 사건과 없는 사건이 서로 다른 사건"),
      mark(rows.rows[0]?.n === "1", `판정 행 있는 사건의 shadow_predictions ${rows.rows[0]?.n ?? 0}건`),
      mark(withRow.incident.status === "ESCALATED_119", `판정 행 있는 사건도 ESCALATED_119까지 감 (지금 ${withRow.incident.status})`),
      ...(problems.length === 0 ? [mark(true, "사건 이력 순서와 알림 건수가 같고, 감지 시각에서 잰 시각 차이가 허용 오차 안")] : problems.map((p) => mark(false, p))),
    ];
    return { isPassed: checks.every((c) => c.startsWith("✅")), checks, incidentId: withRow.incident.id };
  },
};

/** 묶음 1~3의 `P0` API가 Swagger에 모두 있는지. #110 완료 조건 5, #117 완료 조건 3 */
const docsScenario: Scenario = {
  name: "docs",
  title: "묶음 1~3 P0 API가 Swagger(/api/docs)에 보임",
  async run(ctx) {
    const response = await fetch(`${ctx.apiUrl}/api/docs/json`);
    if (!response.ok) {
      return { isPassed: false, checks: [mark(false, `/api/docs/json 응답 HTTP ${response.status}`)] };
    }
    const result = checkPaths(await response.json(), EXPECTED_P0_PATHS);
    const checks = [mark(result.missing.length === 0, `기대 경로 ${EXPECTED_P0_PATHS.length}개 중 ${result.found}개 있음, 빠짐 ${result.missing.length}개`)];
    for (const item of result.missing) {
      checks.push(`   ❌ 빠짐: ${item.method} /api/v1${item.path} (${item.feature}, 묶음 ${item.bundle})`);
    }
    for (const item of result.pending) {
      checks.push(`   ⏳ 병합 대기: ${item.method} /api/v1${item.path} (${item.feature}, #${item.pendingIssue})`);
    }
    return { isPassed: result.missing.length === 0, checks };
  },
};

/**
 * 도는 순서가 중요합니다. 끊김 알림은 진행 중인 체인 사건(회복 확인 대기 포함)이 있는 대상자에게는 미뤄지고(#129),
 * 새 낙상은 진행 중인 사건(1·2차 알림 중)에 병합되므로, 끊김 → 무응답(119로 끝남) → 섀도(무응답 두 번, 119로 끝남) → 회복(대기로 남음) 순서로 돕니다.
 * 도움 요청은 진행 중인 사건(`ESCALATED_119` 포함)이 있으면 그 사건에 합쳐지므로(#170) 끊김 뒤, 낙상 각본 앞에 둡니다(취소 → 119).
 */
export const SCENARIOS: readonly Scenario[] = [docsScenario, offlineScenario, helpCancelScenario, helpCallScenario, lyingScenario, shadowScenario, recoverScenario];

import { randomUUID } from "node:crypto";
import type { RecheckResult, Step } from "@ai-care/contracts";
import { and, count, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { devices, incidentEvents, incidents } from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import type { PushSender } from "../push/fake-push.js";
import type { OutboxContext, OutboxDatabase } from "../queue/outbox.js";
import { REALTIME_CHANNEL, type RealtimeBusMessage } from "../realtime/bus.js";
import { isDeviceConnected } from "../realtime/presence.js";
import type { RedisLike } from "../realtime/redis.js";
import { endRecheckJudgment, readRecheckCameras, startRecheckJudgment, type PostureSummaryRecord, type RecheckCamera } from "../realtime/skeleton-store.js";
import type { IncidentRow } from "./phase-registry.js";
import { enqueueEscalationTimer, secondsAfter } from "./timers.js";

// 119 전 재확인 (명세 03 F-ESC-03 판정 표·1~3번, F-DET-07 "재확인 좌표의 검사", 이슈 #105).
// - 시작(`beginRecheck`): 요청 번호를 새로 내고 다음 동작을 `RECHECK`, 마감을 지금 + `alert.recheck_sec`로 두며 재확인 타이머를 같은 트랜잭션에 넣습니다.
//   커밋한 뒤 `RecheckRequester.publish`가 감지 기기에 `RECHECK_REQUEST`(WebSocket)를 보내고, 끊긴 기기에는 FCM `CHECK_STATE`를 보냅니다.
// - 판정(`decideRecheck`): 서버가 받은 시각과 검사를 통과한 좌표만 씁니다(기기 시각을 쓰지 않음). 좌표 검사는 #101(`backend/api/src/realtime/recheck.service.ts`)입니다.

export type RecheckReason =
  /** 한 대라도 앉음·섬이 `alert.recovery_hold_sec` 이상 이어짐 */
  | "RECOVERED"
  /** 회복을 본 카메라 없이 한 대라도 누움(누운 채 움직여도 같음) */
  | "NOT_UPRIGHT"
  /** 진행 중인 요청 번호가 없음 */
  | "NO_REQUEST"
  /** 지금 요청 번호로 검사를 통과한 좌표가 한 번도 없음(거부된 좌표 포함) */
  | "NO_VERIFIED_FRAME"
  /** 마지막으로 받은 좌표가 `alert.recheck_stale_sec`보다 오래됨 */
  | "STALE"
  /** 받은 좌표가 가림(`UNKNOWN`·`NOT_VISIBLE`)뿐임 */
  | "OCCLUDED"
  /** 앉음·섬으로 바뀌었지만 아직 `alert.recovery_hold_sec`을 채우지 못함 */
  | "RECOVERING"
  /** 관리자 모의 낙상 사건: 좌표 대신 고른 각본으로 판정함(F-ADM-05 6번, `mock-fall.ts`) */
  | "MOCK_FALL_SCENARIO"
  /** 실시간 좌표가 없고(10초 넘게) 감지 폰의 자세 요약이 누움(시연 묶음은 앉음·섬도)임 (F-ESC-11, #177) */
  | "SUMMARY_DANGER"
  /** 실시간 좌표가 없고 감지 폰의 자세 요약이 앉음·섬임. 요약만으로 회복을 판정해도 되는지는 보안 확인 전 */
  | "SUMMARY_RECOVERED"
  /** 실시간 좌표가 없고 자세 요약이 사람 안 보임뿐임 */
  | "SUMMARY_NOT_VISIBLE";

export interface RecheckVerdict {
  result: RecheckResult;
  reason: RecheckReason;
}

const UPRIGHT = new Set<string>(["STANDING", "SITTING", "SIT_OR_STAND"]);
/** 시연 묶음(`sit`)에서 위험 지속으로 보는 자세: 서 있지 않은 자세. 감지 앱의 시연 묶음 확정 조건(`FallJudge.isDown`)과 같습니다(부록 B 338·340번). */
const DOWN_IN_SIT_DEMO = new Set<string>(["LYING", "SITTING", "SIT_OR_STAND"]);

export interface DecideRecheckOptions {
  /**
   * 서버에 저장된 낙상 감지 민감도가 시연(`sit`)이고 사건이 낙상이면 참. 앉음도 위험 지속으로 보고, 선 자세가 `alert.recovery_hold_sec` 이상
   * 이어질 때만 회복으로 봅니다(부록 B 340번 `[제안]`). 기기가 보낸 값이 아니라 서버 저장값으로 정합니다(339번과 같은 이유).
   */
  isSitDemo?: boolean;
  /**
   * 자세 요약(F-ESC-11)을 받은 지 이 시간(초, `alert.recheck_summary_stale_sec`) 안이면 요약을 씁니다. 주지 않으면 요약을 쓰지 않습니다.
   * 요약은 검사를 통과한 좌표(지금 요청 번호, 받은 지 `staleSec` 안)가 한 대도 없을 때만 씁니다. 좌표가 있으면 가림뿐이어도 좌표로 판정합니다.
   */
  summaryStaleSec?: number;
}

/**
 * 재확인 판정(F-ESC-03 판정 표, 2·3번). 지금 요청 번호로 검사를 통과했고 받은 지 `staleSec` 안인 카메라만 셉니다.
 * - 한 대라도 회복 → 회복. 회복을 본 카메라 없이 한 대라도 누움 → 위험 지속.
 * - 그 밖(좌표 없음, 오래됨, 가림뿐, 아직 회복 시간을 채우지 못한 앉음·섬) → 판정 불가.
 * - 시연 묶음(`options.isSitDemo`): 선 자세가 회복 시간을 채운 카메라가 있으면 회복, 없고 서 있지 않은 자세(누움·앉음)가 있으면 위험 지속(부록 B 340번).
 */
export function decideRecheck(
  input: { recheckRequestId: string | null; cameras: readonly RecheckCamera[]; summaries?: readonly PostureSummaryRecord[] },
  nowMs: number,
  staleSec: number,
  options: DecideRecheckOptions = {},
): RecheckVerdict {
  const { recheckRequestId } = input;
  if (recheckRequestId === null) {
    return { result: "UNKNOWN", reason: "NO_REQUEST" };
  }
  const verified = input.cameras.filter((c) => c.requestId === recheckRequestId);
  const fresh = verified.filter((c) => nowMs - c.lastFrameAtMs <= staleSec * 1000);
  if (fresh.length === 0) {
    // 실시간 좌표가 없음(검사를 통과한 좌표가 없거나 모두 오래됨): 자세 요약이 있으면 그것으로 판정합니다(F-ESC-11).
    const fromSummary = options.summaryStaleSec === undefined ? null : decideFromSummaries(input.summaries ?? [], recheckRequestId, nowMs, options.summaryStaleSec, options.isSitDemo === true);
    if (fromSummary) {
      return fromSummary;
    }
    return verified.length === 0 ? { result: "UNKNOWN", reason: "NO_VERIFIED_FRAME" } : { result: "UNKNOWN", reason: "STALE" };
  }
  if (options.isSitDemo) {
    if (fresh.some((c) => c.isStandingRecovered)) {
      return { result: "RECOVERED", reason: "RECOVERED" };
    }
    if (fresh.some((c) => c.lastPosture !== null && DOWN_IN_SIT_DEMO.has(c.lastPosture))) {
      return { result: "DANGER_PERSISTS", reason: "NOT_UPRIGHT" };
    }
    return fresh.some((c) => c.lastPosture === "STANDING") ? { result: "UNKNOWN", reason: "RECOVERING" } : { result: "UNKNOWN", reason: "OCCLUDED" };
  }
  if (fresh.some((c) => c.isRecovered)) {
    return { result: "RECOVERED", reason: "RECOVERED" };
  }
  if (fresh.some((c) => c.lastPosture === "LYING")) {
    return { result: "DANGER_PERSISTS", reason: "NOT_UPRIGHT" };
  }
  if (fresh.some((c) => c.lastPosture !== null && UPRIGHT.has(c.lastPosture))) {
    return { result: "UNKNOWN", reason: "RECOVERING" };
  }
  return { result: "UNKNOWN", reason: "OCCLUDED" };
}

/**
 * 자세 요약으로 판정합니다(F-ESC-11 2번). 지금 요청 번호로 검사를 통과했고 받은 지 `summaryStaleSec` 안인 요약만 셉니다. 셀 요약이 없으면 null.
 * 한 대라도 앉음·섬이면 회복, 아니면 한 대라도 누움이면 위험 지속, 사람 안 보임뿐이면 판정 불가입니다(F-ESC-03 3번과 같은 카메라 규칙).
 * 시연 묶음(`isSitDemo`)은 요약의 앉음·섬도 위험 지속입니다(요약에는 선 자세와 앉은 자세의 구분이 없어 회복으로 보지 않음, 부록 B 340번).
 */
function decideFromSummaries(summaries: readonly PostureSummaryRecord[], requestId: string, nowMs: number, summaryStaleSec: number, isSitDemo: boolean): RecheckVerdict | null {
  const usable = summaries.filter((s) => s.requestId === requestId && nowMs - s.receivedAtMs <= summaryStaleSec * 1000);
  if (usable.length === 0) {
    return null;
  }
  if (isSitDemo) {
    return usable.some((s) => s.posture !== "NOT_VISIBLE") ? { result: "DANGER_PERSISTS", reason: "SUMMARY_DANGER" } : { result: "UNKNOWN", reason: "SUMMARY_NOT_VISIBLE" };
  }
  if (usable.some((s) => s.posture === "SIT_OR_STAND")) {
    return { result: "RECOVERED", reason: "SUMMARY_RECOVERED" };
  }
  if (usable.some((s) => s.posture === "LYING")) {
    return { result: "DANGER_PERSISTS", reason: "SUMMARY_DANGER" };
  }
  return { result: "UNKNOWN", reason: "SUMMARY_NOT_VISIBLE" };
}

export interface RecheckRequester {
  /**
   * 커밋한 뒤 부릅니다. 판정 자료(Redis)에 새 요청 번호를 두고, 대상자의 감지 기기에 `RECHECK_REQUEST`를 보냅니다(서버 사이 전달 채널 → 기기가 붙은 API 서버).
   * 끊긴 기기에는 FCM 데이터 메시지 `command` `CHECK_STATE`를 보냅니다(내용은 싣지 않음, 기기가 `GET /devices/{deviceId}/state`로 받아 감).
   * `isRetry`(판정 불가 뒤 새 좌표 요청)면 붙어 있다고 보이는 기기에도 `CHECK_STATE`를 함께 보냅니다. 좌표가 오지 않았다는 것은 실시간 경로를 믿을 수 없다는 뜻입니다.
   * 던지지 않습니다. 실패하면 판정 때 "판정 불가"가 되어 다시 요청합니다.
   */
  publish(input: { incidentId: string; recipientId: string; requestId: string; previousRequestId: string | null; traceId: string; isRetry: boolean }): Promise<void>;
  /** 지금 판정 자료로 판정합니다. 시각은 이 서버의 시각입니다. */
  judge(input: { incidentId: string; recheckRequestId: string | null; isSitDemo?: boolean }): Promise<RecheckVerdict>;
  /** 재확인이 끝났을 때 판정 자료의 요청 번호 표시를 지웁니다(좌표 자료는 그대로). 던지지 않습니다. */
  end(input: { incidentId: string; traceId: string }): Promise<void>;
}

export interface RecheckRequesterDeps {
  db: Pick<OutboxDatabase, "select">;
  redis: RedisLike;
  /** 감지 폰 FCM. 실제 FCM(#98)이 없는 동안은 기록만 남기는 구현을 넘깁니다. */
  push: PushSender;
  config: Pick<DetectionConfig, "alert">;
  logger: Logger;
  /**
   * 시험에서만 지금 시각(ms)을 바꿔 끼웁니다. 없으면 Redis 서버 시각(`redis.time()`)으로 판정의 "받은 시각 10초"를 잽니다.
   * 좌표를 받은 시각도 API 서버가 같은 Redis 시각으로 남기므로 서버 사이의 시계 차이가 들어가지 않습니다(#105 독립 검토 minor 6번).
   */
  nowMs?: () => number;
}

export function createRecheckRequester(deps: RecheckRequesterDeps): RecheckRequester {
  const { db, redis, push, logger } = deps;
  const nowMs = deps.nowMs ?? (() => redis.time());

  return {
    async publish(input) {
      const { incidentId, traceId } = input;
      try {
        await startRecheckJudgment(redis, incidentId, input.requestId, input.previousRequestId);
        const rows = await db
          .select({ id: devices.id, fcmToken: devices.fcmToken })
          .from(devices)
          .where(and(eq(devices.recipientId, input.recipientId), eq(devices.status, "ACTIVE"), isNull(devices.revokedAt)))
          .orderBy(devices.createdAt, devices.id);
        if (rows.length === 0) {
          logger.warn("재확인을 요청할 감지 기기가 없음", { traceId, incidentId });
          return;
        }
        const message: RealtimeBusMessage = {
          kind: "DEVICE_COMMAND",
          deviceIds: rows.map((d) => d.id),
          type: "RECHECK_REQUEST",
          payload: { incidentId, recheckRequestId: input.requestId },
          traceId,
        };
        await redis.publish(REALTIME_CHANNEL, JSON.stringify(message));

        let pushed = 0;
        for (const device of rows) {
          if (!input.isRetry && (await isDeviceConnected(redis, device.id))) {
            continue;
          }
          if (!device.fcmToken) {
            logger.warn("감지 기기에 FCM 토큰이 없어 CHECK_STATE를 보내지 못함", { traceId, incidentId, deviceId: device.id });
            continue;
          }
          const result = await push.send({ token: device.fcmToken, data: { command: "CHECK_STATE" } });
          if (result.ok) {
            pushed += 1;
          } else {
            logger.warn("CHECK_STATE 발송 실패", { traceId, incidentId, deviceId: device.id, reason: result.error });
          }
        }
        logger.info("재확인을 요청함", { traceId, incidentId, deviceCount: rows.length, checkStateCount: pushed, isRetry: input.isRetry });
      } catch (error) {
        logger.error("재확인 요청을 보내지 못함", { traceId, incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
      }
    },

    async judge(input) {
      const data = await readRecheckCameras(redis, input.incidentId);
      // 요청 번호는 DB(사건 행)의 값이 기준입니다. Redis의 표시는 판정 자료를 고르는 데만 씁니다.
      return decideRecheck({ recheckRequestId: input.recheckRequestId, cameras: data.cameras, summaries: data.summaries }, await nowMs(), deps.config.alert.recheck_stale_sec, {
        isSitDemo: input.isSitDemo === true,
        summaryStaleSec: deps.config.alert.recheck_summary_stale_sec,
      });
    },

    async end(input) {
      try {
        await endRecheckJudgment(redis, input.incidentId);
      } catch (error) {
        logger.warn("재확인 표시를 지우지 못함", { traceId: input.traceId, incidentId: input.incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
      }
    },
  };
}

/**
 * 재확인 타이머의 `seq`(중복 방지 키). 이 사건에 남은 재확인 결과(`RECHECK`)와 재확인으로 넘긴 이력(`STEP_CHANGED`, `toPhase` `RECHECK`)의 수입니다.
 * 처음 시작은 0이고, 다시 시작하는 쪽(판정 불가, 119 보류 끝, 전체 상한으로 미룬 뒤)은 그 앞에 이 두 이력 가운데 하나를 남기므로 값이 늘 커집니다.
 */
async function recheckRound(ctx: OutboxContext, incidentId: string): Promise<number> {
  const [row] = await ctx.tx
    .select({ n: count() })
    .from(incidentEvents)
    .where(
      and(
        eq(incidentEvents.incidentId, incidentId),
        or(eq(incidentEvents.kind, "RECHECK"), and(eq(incidentEvents.kind, "STEP_CHANGED"), sql`${incidentEvents.detail}->>'toPhase' = 'RECHECK'`)),
      ),
    );
  return Number(row?.n ?? 0);
}

/**
 * 재확인 타이머(`ESCALATION_TIMER`, `phase` `RECHECK`)를 부르는 쪽 트랜잭션의 아웃박스에 넣습니다. `dueAt`은 사건의 `timer_due_at`과 같아야 합니다.
 * 2단계 사건은 `step` 2, 늦게 도착한 기록의 사건(단계 없음)은 `step` 1입니다. `seq`는 이 사건의 재확인 회차(`recheckRound`)입니다.
 */
export async function enqueueRecheckTimer(
  ctx: OutboxContext,
  alert: Pick<DetectionConfig["alert"], "recheck_sec">,
  incident: Pick<IncidentRow, "id" | "traceId" | "currentStep">,
  dueAt: Date,
): Promise<void> {
  const step: Step = incident.currentStep === 2 ? 2 : 1;
  const seq = await recheckRound(ctx, incident.id);
  await enqueueEscalationTimer(ctx, { incidentId: incident.id, traceId: incident.traceId, step, phase: "RECHECK", dueAt, delaySec: alert.recheck_sec, seq });
}

export interface BeginRecheckResult {
  requestId: string;
  dueAt: Date;
  /** 커밋한 뒤 부릅니다(요청 보내기). 요청기가 없으면 아무것도 하지 않습니다. */
  afterCommit: () => Promise<void>;
}

/**
 * 재확인을 시작합니다. 부르는 쪽 트랜잭션에서: 조건부 업데이트(`condition`과 사건 ID)로 새 요청 번호·시작 시각을 두고 앞 결과를 비우며,
 * 다음 동작 `RECHECK`, 마감 지금 + `alert.recheck_sec`를 저장하고 재확인 타이머(`ESCALATION_TIMER`, `phase` `RECHECK`)를 넣습니다.
 * 바뀐 행이 없으면 null이고 아무것도 넣지 않습니다.
 * 2단계 사건은 `step` 2, 늦게 도착한 기록의 사건(단계 없음)은 `step` 1로 타이머를 겁니다.
 */
export async function beginRecheck(
  ctx: OutboxContext,
  deps: { alert: Pick<DetectionConfig["alert"], "recheck_sec">; requester?: RecheckRequester | undefined },
  incident: Pick<IncidentRow, "id" | "recipientId" | "traceId" | "currentStep" | "recheckRequestId">,
  now: Date,
  options: { condition: SQL | undefined; isRetry: boolean; /** 누움 확인 사건이 재확인으로 넘어갈 때 같은 조건부 업데이트로 방식을 낙상 체인으로 바꿉니다(F-INC-08, #176). */ switchToChain?: boolean },
): Promise<BeginRecheckResult | null> {
  const requestId = randomUUID();
  const dueAt = secondsAfter(now, deps.alert.recheck_sec);
  const changed = await ctx.tx
    .update(incidents)
    .set({ recheckRequestId: requestId, recheckLastSeq: null, recheckResult: null, recheckStartedAt: now, timerPhase: "RECHECK", timerDueAt: dueAt, ...(options.switchToChain ? { escalationMode: "CHAIN" as const } : {}) })
    .where(and(eq(incidents.id, incident.id), options.condition))
    .returning({ id: incidents.id });
  if (changed.length === 0) {
    return null;
  }
  await enqueueRecheckTimer(ctx, deps.alert, incident, dueAt);
  const requester = deps.requester;
  return {
    requestId,
    dueAt,
    afterCommit: async () => {
      await requester?.publish({
        incidentId: incident.id,
        recipientId: incident.recipientId,
        requestId,
        previousRequestId: incident.recheckRequestId,
        traceId: incident.traceId,
        isRetry: options.isRetry,
      });
    },
  };
}

/**
 * 감지 폰 FCM(`CHECK_STATE`)의 기록 발송기. 실제 FCM 발송(#98)이 없는 동안 워커가 씁니다(#102의 기록 발송기와 같은 자리).
 * 토큰은 로그에 남기지 않고 보낸 사실만 남깁니다. #98이 생기면 이 자리를 실제 발송 함수로 바꿉니다.
 */
export function createRecordingDevicePush(logger: Logger): PushSender {
  return {
    async send(message) {
      logger.info("감지 폰 FCM 데이터 메시지를 기록함(실제 FCM 전)", { command: message.data.command ?? null });
      return { ok: true, messageId: `recorded-${randomUUID()}` };
    },
  };
}

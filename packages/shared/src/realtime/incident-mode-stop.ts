import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { devices, incidentEvents, incidents, liveRooms } from "../db/schema/index.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import type { DbExecutor, OutboxDatabase } from "../queue/outbox.js";
import { REALTIME_CHANNEL, type DeviceCommandType, type RealtimeBusMessage } from "./bus.js";
import { decideIncidentModeKeep, type ModeKeepConditions, type ModeKeepDecision } from "./incident-mode.js";
import type { RedisLike } from "./redis.js";

// 사건 모드 중지와 영상 중지 (명세 03 F-DET-07 4번, F-INC-07 1번, 이슈 #101·#134).
// API(사건 모드 서비스, #101)와 긴급 워커(종료 후처리, #134)가 같은 함수를 씁니다. 그래서 api가 아니라 여기에 둡니다.
// - `INCIDENT_MODE_STOP`: 유지 조건이 모두 끝났을 때 한 번(`incident_events`에 `MODE_STOPPED`). 판정은 `decideIncidentModeKeep` 하나입니다.
// - `STREAM_STOP`: 조치 즉시. 유지 조건과 상관없습니다(부록 B 103번).

/**
 * 체인 진행(`NOTIFYING_1ST`·`NOTIFYING_2ND`)은 사건 상태로 압니다.
 * 실시간 열람 시간(`LIVE_VIEW`, #182)은 `db`를 넘기면 그 사건의 열람 방이 닫히지 않았고 만료 시각이 지나지 않았는지로 봅니다(넘기지 않으면 "남아 있지 않음").
 * 닫은 뒤 확인(`CLOSE_CHECK`)·출동 확인(`DISPATCH_CHECK`)은 사건의 다음 동작(`timerPhase`)과 119 보류 사유(`callHoldReason`)로 봅니다(#135, 모르면 "남아 있지 않음").
 * 대응 중 시간(`RESPONSE`)의 실제 판정은 만드는 이슈가 생길 때까지 "남아 있지 않음"입니다.
 */
export function createDbModeConditions(db?: Pick<DbExecutor, "select">): ModeKeepConditions {
  return {
    async evaluate(incident, now, tx) {
      // 출동 확인 끝의 119 보류·재확인(`DISPATCH_NO_REPLY`)도 출동 확인이 이어지는 동안으로 봅니다(F-INC-11, #135).
      const isDispatchHold = incident.callHoldReason === "DISPATCH_NO_REPLY" && (incident.timerPhase === "CALL_HOLD" || incident.timerPhase === "RECHECK");
      return {
        CHAIN: incident.status === "NOTIFYING_1ST" || incident.status === "NOTIFYING_2ND",
        LIVE_VIEW: db ? await isLiveViewOpen(tx ?? db, incident.id, now) : false,
        RESPONSE: false,
        DISPATCH_CHECK: incident.status === "RESOLVED" && (incident.timerPhase === "DISPATCH_CHECK" || isDispatchHold),
        CLOSE_CHECK: incident.status === "DISMISSED" && incident.timerPhase === "CLOSE_CHECK",
      };
    },
  };
}

/** 열람 방이 열려 있고(`closed_at` 없음) 만료 시각이 `now`보다 뒤인지 */
async function isLiveViewOpen(db: Pick<DbExecutor, "select">, incidentId: string, now: Date): Promise<boolean> {
  const rows = await db
    .select({ id: liveRooms.id })
    .from(liveRooms)
    .where(and(eq(liveRooms.incidentId, incidentId), isNull(liveRooms.closedAt), gt(liveRooms.expiresAt, now)))
    .limit(1);
  return rows.length > 0;
}

/** 대상자의 사용 중인 감지 기기(폐기되지 않은 것) */
export async function findActiveRecipientDevices(db: DbExecutor, recipientId: string): Promise<{ id: string }[]> {
  return db
    .select({ id: devices.id })
    .from(devices)
    .where(and(eq(devices.recipientId, recipientId), eq(devices.status, "ACTIVE"), isNull(devices.revokedAt)))
    .orderBy(devices.createdAt, devices.id);
}

/** 감지 기기에 지시를 보냅니다(서버 사이 전달 채널 → 기기가 붙은 API 서버). 붙어 있지 않은 기기는 상태 확인(`GET /devices/{deviceId}/state`)으로 받아 갑니다. */
export async function publishDeviceCommand(
  redis: Pick<RedisLike, "publish">,
  deviceIds: readonly string[],
  command: { type: DeviceCommandType; payload: Record<string, unknown> },
  traceId: string,
): Promise<void> {
  if (deviceIds.length === 0) {
    return;
  }
  const message: RealtimeBusMessage = { kind: "DEVICE_COMMAND", deviceIds: [...deviceIds], type: command.type, payload: command.payload, traceId };
  await redis.publish(REALTIME_CHANNEL, JSON.stringify(message));
}

export interface IncidentModeStopDeps {
  db: OutboxDatabase;
  redis: Pick<RedisLike, "publish">;
  conditions: ModeKeepConditions;
}

export interface IncidentModeStopResult {
  stopped: boolean;
  decision: ModeKeepDecision | null;
}

/**
 * 유지 조건이 모두 끝났으면 `INCIDENT_MODE_STOP`을 한 번 보냅니다(`incident_events`에 `MODE_STOPPED`).
 * 사건 행을 잠가 같은 사건을 동시에 부르는 처리(종료 후처리, 유지 조건이 끝나는 쪽)가 있어도 한 번만 나갑니다.
 */
export async function stopIncidentModeIfDone(deps: IncidentModeStopDeps, input: { incidentId: string; traceId: string }): Promise<IncidentModeStopResult> {
  const { db, redis, conditions } = deps;
  const { incidentId, traceId } = input;
  const outcome = await db.transaction(async (tx) => {
    const [incident] = await tx
      .select({ id: incidents.id, recipientId: incidents.recipientId, status: incidents.status, timerPhase: incidents.timerPhase, callHoldReason: incidents.callHoldReason })
      .from(incidents)
      .where(eq(incidents.id, incidentId))
      .limit(1)
      .for("update");
    if (!incident) {
      return null;
    }
    const now = await dbNow(tx);
    const decision = await decideIncidentModeKeep(conditions, incident, now, tx);
    if (decision.keep || (await lastModeEventKind(tx, incidentId)) === "MODE_STOPPED") {
      return { incident, decision, shouldSend: false };
    }
    const deviceCount = (await findActiveRecipientDevices(tx, incident.recipientId)).length;
    await recordIncidentEvent(tx, { incidentId, kind: "MODE_STOPPED", detail: { deviceCount } });
    return { incident, decision, shouldSend: true };
  });
  if (!outcome) {
    return { stopped: false, decision: null };
  }
  if (outcome.shouldSend) {
    const targets = await findActiveRecipientDevices(db, outcome.incident.recipientId);
    await publishDeviceCommand(redis, targets.map((d) => d.id), { type: "INCIDENT_MODE_STOP", payload: { incidentId } }, traceId);
  }
  return { stopped: outcome.shouldSend, decision: outcome.decision };
}

/** 이 사건의 사건 모드 이력 중 가장 나중 것 */
async function lastModeEventKind(tx: DbExecutor, incidentId: string): Promise<"MODE_STARTED" | "MODE_STOPPED" | null> {
  const [row] = await tx
    .select({ kind: incidentEvents.kind })
    .from(incidentEvents)
    .where(and(eq(incidentEvents.incidentId, incidentId), inArray(incidentEvents.kind, ["MODE_STARTED", "MODE_STOPPED"])))
    .orderBy(desc(incidentEvents.occurredAt), desc(incidentEvents.createdAt), desc(incidentEvents.id))
    .limit(1);
  return (row?.kind as "MODE_STARTED" | "MODE_STOPPED" | undefined) ?? null;
}

async function dbNow(db: DbExecutor): Promise<Date> {
  const result = await db.execute<{ now: Date | string }>(sql`SELECT now() AS now`);
  return new Date(result.rows[0]!.now);
}

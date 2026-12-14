import type { DetectionConfig, Logger, PushSender } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import { recordIncidentEvent } from "@ai-care/shared/incident";
import {
  decideIncidentModeKeep,
  isDeviceConnected,
  REALTIME_CHANNEL,
  type ModeKeepCondition,
  type ModeKeepConditions,
  type ModeKeepDecision,
  type RealtimeBusMessage,
  type RedisLike,
} from "@ai-care/shared/realtime";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as repo from "./repository.js";

// 사건 모드 시작·중지·상태 (명세 03 F-DET-07, F-INC-07 1번, 이슈 #101).
// - 시작: 같은 대상자의 다른 기기에 `INCIDENT_MODE_START`. WebSocket이 끊겨 있으면 FCM 데이터 메시지 `command` `CHECK_STATE`(내용은 싣지 않음).
// - 중지: 유지 조건이 모두 끝났을 때 `INCIDENT_MODE_STOP`을 한 번. 유지 판정 함수는 `decideIncidentModeKeep` 하나입니다.
// - 상태: `GET /devices/{deviceId}/state`와 다시 연결한 기기에 보내는 현재 상태가 같은 판정을 씁니다.

type Db = NodePgDatabase<typeof schema>;

export interface IncidentModeDeps {
  db: Db;
  redis: RedisLike;
  /** 끊긴 기기에 보내는 FCM 데이터 메시지. 실제 FCM은 #98 뒤에 붙입니다(지금은 가짜나 로그만 남기는 구현). */
  push: PushSender;
  /** 유지 조건의 실제 판정. 체인 진행은 `createDbModeConditions`, 나머지는 #134·#135가 만듭니다. */
  conditions: ModeKeepConditions;
  config: Pick<DetectionConfig, "incident" | "realtime">;
  logger: Logger;
}

export interface DeviceCommand {
  type: "INCIDENT_MODE_START" | "INCIDENT_MODE_STOP" | "RECHECK_REQUEST";
  payload: Record<string, unknown>;
}

export interface DeviceModeState {
  isIncidentMode: boolean;
  /** 사건 모드를 유지하는 사건. 없으면 null */
  incidentId: string | null;
  /** 그 대상자에게 `RECOVERY_PENDING` 사건이 있으면 참(G-48) */
  recoveryPending: boolean;
  /** 진행 중인 재확인 요청 번호. 없으면 null(G-74) */
  recheckRequestId: string | null;
  /** 시험·로그용: 남아 있는 유지 조건 */
  reasons: ModeKeepCondition[];
}

/**
 * 사건 행으로 알 수 있는 유지 조건. 실시간 열람·대응 중 시간(`LIVE_VIEW`·`RESPONSE`)의 판정은 #134·#182가 만들 때까지 "남아 있지 않음"입니다.
 * - 체인 진행: `NOTIFYING_1ST`·`NOTIFYING_2ND`.
 * - 닫은 뒤 확인(#135, F-INC-10 2번): 다음 동작이 `CLOSE_CHECK`인 동안(닫은 뒤 30초).
 * - 출동 확인(#135, F-INC-11): 다음 동작이 `DISPATCH_CHECK`이거나, 그 끝의 119 보류·재확인(`call_hold_reason` `DISPATCH_NO_REPLY`) 중인 동안.
 */
export function createDbModeConditions(): ModeKeepConditions {
  return {
    async evaluate(incident) {
      const isDispatchHold = incident.callHoldReason === "DISPATCH_NO_REPLY" && (incident.timerPhase === "CALL_HOLD" || incident.timerPhase === "RECHECK");
      return {
        CHAIN: incident.status === "NOTIFYING_1ST" || incident.status === "NOTIFYING_2ND",
        LIVE_VIEW: false,
        RESPONSE: false,
        DISPATCH_CHECK: incident.status === "RESOLVED" && (incident.timerPhase === "DISPATCH_CHECK" || isDispatchHold),
        CLOSE_CHECK: incident.status === "DISMISSED" && incident.timerPhase === "CLOSE_CHECK",
      };
    },
  };
}

export function createIncidentModeService(deps: IncidentModeDeps) {
  const { db, redis, push, conditions, config, logger } = deps;
  // 끝난 사건이 대응 중 시간(조치 뒤 60분 + 연장 30분 × 2번)까지 유지 후보로 남는 기간
  const closedWindowMin =
    config.incident.contact_view_after_close_min + config.incident.contact_view_extend_min * config.incident.contact_view_extend_max_count;

  async function publishCommand(deviceIds: string[], command: DeviceCommand, traceId: string): Promise<void> {
    if (deviceIds.length === 0) {
      return;
    }
    const message: RealtimeBusMessage = { kind: "DEVICE_COMMAND", deviceIds, type: command.type, payload: command.payload, traceId };
    await redis.publish(REALTIME_CHANNEL, JSON.stringify(message));
  }

  return {
    publishCommand,

    /**
     * 사건이 생겼을 때 사건 모드를 시작합니다. `sourceDeviceId`는 이벤트를 보낸 기기로, 이벤트 응답의 사건 ID로 이미 시작하므로 지시를 보내지 않습니다.
     * `incident_events`에 `MODE_STARTED`를 한 줄 남깁니다(07장 4-4, G-53). 던지지 않습니다: 사건은 이미 만들어졌습니다.
     */
    async startIncidentMode(input: { incidentId: string; recipientId: string; sourceDeviceId: string | null; traceId: string }): Promise<{ connected: number; pushed: number }> {
      const { incidentId, recipientId, sourceDeviceId, traceId } = input;
      try {
        const targets = (await repo.findRecipientDevices(db, recipientId)).filter((d) => d.id !== sourceDeviceId);
        const presence = await Promise.all(targets.map(async (d) => ({ ...d, isConnected: await isDeviceConnected(redis, d.id) })));
        const connected = presence.filter((d) => d.isConnected);
        const offline = presence.filter((d) => !d.isConnected);

        await recordIncidentEvent(db, {
          incidentId,
          kind: "MODE_STARTED",
          detail: { deviceCount: targets.length, connectedCount: connected.length, pushCount: offline.filter((d) => d.fcmToken).length },
        });
        await publishCommand(connected.map((d) => d.id), { type: "INCIDENT_MODE_START", payload: { incidentId } }, traceId);

        let pushed = 0;
        for (const device of offline) {
          if (!device.fcmToken) {
            logger.warn("끊긴 기기에 FCM 토큰이 없어 CHECK_STATE를 보내지 못함", { traceId, incidentId, deviceId: device.id });
            continue;
          }
          // FCM에는 지시 내용을 싣지 않습니다. 기기가 `GET /devices/{deviceId}/state`로 받아 갑니다(명세 06장 5).
          const result = await push.send({ token: device.fcmToken, data: { command: "CHECK_STATE" } });
          if (result.ok) {
            pushed += 1;
          } else {
            logger.warn("CHECK_STATE 발송 실패", { traceId, incidentId, deviceId: device.id, reason: result.error });
          }
        }
        return { connected: connected.length, pushed };
      } catch (error) {
        logger.error("사건 모드를 시작하지 못함", { traceId, incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
        return { connected: 0, pushed: 0 };
      }
    },

    /**
     * 유지 조건이 모두 끝났으면 `INCIDENT_MODE_STOP`을 한 번 보냅니다(`incident_events`에 `MODE_STOPPED`).
     * 사건 행을 잠가 같은 사건을 동시에 부르는 처리(종료 후처리 #134, 주기 점검)가 있어도 한 번만 나갑니다. 부르는 쪽은 #134입니다.
     */
    async stopIncidentModeIfDone(input: { incidentId: string; traceId: string }): Promise<{ stopped: boolean; decision: ModeKeepDecision | null }> {
      const { incidentId, traceId } = input;
      const outcome = await db.transaction(async (tx) => {
        const incident = await repo.lockIncident(tx, incidentId);
        if (!incident) {
          return null;
        }
        const decision = await decideIncidentModeKeep(conditions, incident, await repo.dbNow(tx));
        if (decision.keep || (await repo.lastModeEventKind(tx, incidentId)) === "MODE_STOPPED") {
          return { incident, decision, shouldSend: false };
        }
        const deviceCount = (await repo.findRecipientDevices(tx, incident.recipientId)).length;
        await recordIncidentEvent(tx, { incidentId, kind: "MODE_STOPPED", detail: { deviceCount } });
        return { incident, decision, shouldSend: true };
      });
      if (!outcome) {
        return { stopped: false, decision: null };
      }
      if (outcome.shouldSend) {
        const devices = await repo.findRecipientDevices(db, outcome.incident.recipientId);
        await publishCommand(devices.map((d) => d.id), { type: "INCIDENT_MODE_STOP", payload: { incidentId } }, traceId);
      }
      return { stopped: outcome.shouldSend, decision: outcome.decision };
    },

    /** 대상자의 기기가 지금 사건 모드를 유지해야 하는지와 `GET /devices/{deviceId}/state`의 나머지 값 */
    async deviceState(recipientId: string): Promise<DeviceModeState> {
      const now = await repo.dbNow(db);
      const candidates = await repo.findModeCandidates(db, recipientId, new Date(now.getTime() - closedWindowMin * 60_000));
      let keeping: { id: string; decision: ModeKeepDecision } | null = null;
      for (const incident of candidates) {
        const decision = await decideIncidentModeKeep(conditions, incident, now);
        if (decision.keep) {
          keeping = { id: incident.id, decision };
          break;
        }
      }
      const inRecheck = candidates.find((i) => i.recheckRequestId !== null && i.recheckResult === null && repo.isRecheckOpenIncident(i));
      return {
        isIncidentMode: keeping !== null,
        incidentId: keeping?.id ?? null,
        recoveryPending: await repo.hasRecoveryPending(db, recipientId),
        // 사건 모드가 아닌데 재확인 번호만 남는 일은 없도록, 모드를 유지하는 사건의 번호만 줍니다.
        recheckRequestId: keeping && inRecheck?.id === keeping.id ? inRecheck.recheckRequestId : null,
        reasons: keeping?.decision.reasons ?? [],
      };
    },

    /** 기기가 (다시) 연결해 `AUTH`를 마쳤을 때 보내 줄 현재 상태 */
    async currentCommands(recipientId: string): Promise<DeviceCommand[]> {
      const state = await this.deviceState(recipientId);
      if (!state.isIncidentMode || !state.incidentId) {
        return [];
      }
      const commands: DeviceCommand[] = [{ type: "INCIDENT_MODE_START", payload: { incidentId: state.incidentId } }];
      if (state.recheckRequestId) {
        commands.push({ type: "RECHECK_REQUEST", payload: { incidentId: state.incidentId, recheckRequestId: state.recheckRequestId } });
      }
      return commands;
    },
  };
}

export type IncidentModeService = ReturnType<typeof createIncidentModeService>;

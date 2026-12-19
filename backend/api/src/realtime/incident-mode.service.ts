import type { DetectionConfig, Logger, PushSender } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import { recordIncidentEvent } from "@ai-care/shared/incident";
import {
  createDbModeConditions,
  decideIncidentModeKeep,
  isDeviceConnected,
  publishDeviceCommand,
  stopIncidentModeIfDone,
  type ModeKeepCondition,
  type ModeKeepConditions,
  type ModeKeepDecision,
  type RedisLike,
} from "@ai-care/shared/realtime";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { LiveStream } from "../live/stream.js";
import * as repo from "./repository.js";

// 사건 모드 시작·중지·상태 (명세 03 F-DET-07, F-INC-07 1번, 이슈 #101).
// - 시작: 같은 대상자의 다른 기기에 `INCIDENT_MODE_START`. WebSocket이 끊겨 있으면 FCM 데이터 메시지 `command` `CHECK_STATE`(내용은 싣지 않음).
// - 중지: 유지 조건이 모두 끝났을 때 `INCIDENT_MODE_STOP`을 한 번. 유지 판정 함수는 `decideIncidentModeKeep` 하나입니다.
// - 상태: `GET /devices/{deviceId}/state`와 다시 연결한 기기에 보내는 현재 상태가 같은 판정을 씁니다.
// - 영상 송출(#185): 사건이 생기면 영상 열람에 동의한 대상자의 모든 감지 기기(이벤트를 보낸 기기 포함)에 `STREAM_START`.
//   끊긴 기기는 위의 FCM `CHECK_STATE` 뒤 상태 조회의 `stream`으로 받습니다. 지시 여부와 토큰은 `live/stream.ts` 하나가 정합니다.

type Db = NodePgDatabase<typeof schema>;

export interface IncidentModeDeps {
  db: Db;
  redis: RedisLike;
  /** 끊긴 기기에 보내는 FCM 데이터 메시지. API는 `devices/device-push.ts`가 고릅니다(FCM이 꺼져 있으면 보내지 않음, #1004). */
  push: PushSender;
  /** 유지 조건의 실제 판정. 체인 진행은 `createDbModeConditions`, 나머지는 #134·#135가 만듭니다. */
  conditions: ModeKeepConditions;
  config: Pick<DetectionConfig, "incident" | "realtime">;
  logger: Logger;
  /** 영상 송출 지시(#185). 생략하면 `STREAM_START`를 보내지 않습니다. */
  stream?: Pick<LiveStream, "instructionFor">;
}

export interface DeviceCommand {
  type: "INCIDENT_MODE_START" | "INCIDENT_MODE_STOP" | "RECHECK_REQUEST" | "STREAM_START";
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

/** 유지 조건의 실제 판정. 긴급 워커의 종료 후처리(#134)와 같은 것을 쓰려고 `@ai-care/shared/realtime`으로 옮겼습니다. */
export { createDbModeConditions };

export function createIncidentModeService(deps: IncidentModeDeps) {
  const { db, redis, push, conditions, config, logger, stream } = deps;
  // 끝난 사건이 대응 중 시간(조치 뒤 60분 + 연장 30분 × 2번)까지 유지 후보로 남는 기간
  const closedWindowMin =
    config.incident.contact_view_after_close_min + config.incident.contact_view_extend_min * config.incident.contact_view_extend_max_count;

  async function publishCommand(deviceIds: string[], command: DeviceCommand, traceId: string): Promise<void> {
    await publishDeviceCommand(redis, deviceIds, command, traceId);
  }

  /**
   * 붙어 있는 감지 기기 하나하나에 `STREAM_START`(기기마다 송출 토큰이 다름). 지시가 없는 사건(미동의·영상 꺼짐·끝난 사건)이면 보내지 않습니다.
   * 던지지 않습니다: 영상이 실패해도 사건 모드와 체인은 그대로여야 합니다(F-LIVE-04).
   */
  async function startStream(incidentId: string, connectedDeviceIds: readonly string[], traceId: string): Promise<number> {
    if (!stream || connectedDeviceIds.length === 0) return 0;
    let sent = 0;
    try {
      for (const deviceId of connectedDeviceIds) {
        const instruction = await stream.instructionFor({ incidentId, deviceId, traceId });
        if (!instruction) return sent;
        await publishCommand([deviceId], { type: "STREAM_START", payload: instruction }, traceId);
        sent += 1;
      }
    } catch (error) {
      logger.warn("영상 송출 지시를 보내지 못함", { traceId, incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
    return sent;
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
        const all = await Promise.all((await repo.findRecipientDevices(db, recipientId)).map(async (d) => ({ ...d, isConnected: await isDeviceConnected(redis, d.id) })));
        const targets = all.filter((d) => d.id !== sourceDeviceId);
        const connected = targets.filter((d) => d.isConnected);
        const offline = targets.filter((d) => !d.isConnected);

        await recordIncidentEvent(db, {
          incidentId,
          kind: "MODE_STARTED",
          detail: { deviceCount: targets.length, connectedCount: connected.length, pushCount: offline.filter((d) => d.fcmToken).length },
        });
        await publishCommand(connected.map((d) => d.id), { type: "INCIDENT_MODE_START", payload: { incidentId } }, traceId);
        // 영상 송출은 "그 대상자의 모든 기기"라 이벤트를 보낸 기기도 받습니다(F-LIVE-03 1번).
        await startStream(incidentId, all.filter((d) => d.isConnected).map((d) => d.id), traceId);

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
     * 사건 행을 잠가 같은 사건을 동시에 부르는 처리(종료 후처리 #134, 유지 조건이 끝나는 쪽)가 있어도 한 번만 나갑니다.
     */
    async stopIncidentModeIfDone(input: { incidentId: string; traceId: string }): Promise<{ stopped: boolean; decision: ModeKeepDecision | null }> {
      // 판정과 한 번만 보내기는 긴급 워커의 종료 후처리(#134)와 같은 공통 함수입니다.
      return stopIncidentModeIfDone({ db, redis, conditions }, input);
    },

    /** 사건 모드를 유지하는 사건에서 이 기기의 송출 지시. 실패하면 null(영상만 빠지고 상태 조회·재연결은 이어 감) */
    async streamInstruction(incidentId: string, deviceId: string, traceId?: string) {
      if (!stream) return null;
      try {
        return await stream.instructionFor({ incidentId, deviceId, ...(traceId ? { traceId } : {}) });
      } catch (error) {
        logger.warn("영상 송출 지시를 만들지 못함", { incidentId, deviceId, reason: error instanceof Error ? error.name : "UNKNOWN" });
        return null;
      }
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

    /** 기기가 (다시) 연결해 `AUTH`를 마쳤을 때 보내 줄 현재 상태(사건 모드, 재확인 요청, 영상 송출 #185) */
    async currentCommands(recipientId: string, deviceId: string): Promise<DeviceCommand[]> {
      const state = await this.deviceState(recipientId);
      if (!state.isIncidentMode || !state.incidentId) {
        return [];
      }
      const commands: DeviceCommand[] = [{ type: "INCIDENT_MODE_START", payload: { incidentId: state.incidentId } }];
      if (state.recheckRequestId) {
        commands.push({ type: "RECHECK_REQUEST", payload: { incidentId: state.incidentId, recheckRequestId: state.recheckRequestId } });
      }
      const instruction = await this.streamInstruction(state.incidentId, deviceId);
      if (instruction) {
        commands.push({ type: "STREAM_START", payload: instruction });
      }
      return commands;
    },
  };
}

export type IncidentModeService = ReturnType<typeof createIncidentModeService>;

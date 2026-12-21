import type { DeviceEvent } from "@ai-care/contracts";
import type { DetectionConfig, Logger, SendOpsAlert } from "@ai-care/shared";
import { createOutboxContext, type Outbox } from "@ai-care/shared/queue";
import { tryActivateRecipient } from "@ai-care/shared/recipients";
import { schema } from "@ai-care/shared/db";
import { DEVICE_STATE_KEYS, isBelowMinAppVersion, readWarningsJson } from "@ai-care/shared/devices";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as repo from "./device-events.repository.js";

// heartbeat 수집 (명세 02 F-DEV-04 1·2번, 이슈 #99 할 일 1·5·6·8).
// 마지막 수신 시각은 DB 시각입니다. 기기 시각(`deviceTime`, `lastMotionAt`)은 서버 시각과의 차이로만 쓰고 믿지 않습니다.
// 끊김 감지와 알림은 워커의 점검(`@ai-care/shared/devices`의 `runOfflineCheck`)이 합니다. 여기서는 상태만 남깁니다.

export interface HeartbeatDeps {
  db: NodePgDatabase<typeof schema>;
  config: Pick<DetectionConfig, "device">;
  /** 운영 알림(#80). 기기 번호만 싣습니다. */
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
  /** 끊김→켜짐일 때 운영 중 자동 전환(#956)이 만든 푸시를 커밋 직후 발행합니다. */
  outbox: Pick<Outbox, "publishNow">;
}

type HeartbeatEvent = Extract<DeviceEvent, { type: "HEARTBEAT" }>;

export interface HeartbeatDevice {
  id: string;
}

export function createHeartbeatService(deps: HeartbeatDeps) {
  const { db, config, logger } = deps;

  return {
    async receive(device: HeartbeatDevice, event: HeartbeatEvent, traceId: string): Promise<void> {
      const payload = event.payload;
      const { becameBelowMin, now, pendingIds } = await db.transaction(async (tx) => {
        const now = await repo.dbNow(tx);
        const row = await repo.lockDeviceState(tx, device.id, config.device.offline_threshold_sec);
        if (!row) {
          throw new Error("기기를 찾을 수 없습니다");
        }
        const before = readWarningsJson(row.warnings);
        const next = { ...before };
        const stamp = now.toISOString();
        // "처음 그렇게 된 시각"을 지키고(이미 있으면 그대로), 풀리면 지웁니다.
        const track = (key: string, isOn: boolean): void => {
          if (!isOn) {
            delete next[key];
          } else if (!(key in next)) {
            next[key] = stamp;
          }
        };
        track(DEVICE_STATE_KEYS.TOO_DARK_SINCE, payload.isTooDark);
        track(DEVICE_STATE_KEYS.CAMERA_FAILED_SINCE, !payload.isCameraOk);
        const isBelowMin = isBelowMinAppVersion(payload.appVersion, config.device.min_supported_app_version);
        track(DEVICE_STATE_KEYS.APP_VERSION_BELOW_MIN, isBelowMin);

        // 기기 시계가 틀려도 움직임 시각이 서버 시각 기준이 되게 고치고, 미래 시각은 지금으로 막습니다.
        const clockSkewSec = Math.round((new Date(payload.deviceTime).getTime() - now.getTime()) / 1000);
        const motionMs = payload.lastMotionAt === null ? null : new Date(payload.lastMotionAt).getTime() - clockSkewSec * 1000;
        await repo.applyHeartbeat(tx, device.id, now, {
          batteryPct: payload.batteryPct,
          isCharging: payload.isCharging,
          temperatureC: payload.temperatureC,
          actualFps: payload.actualFps,
          isCameraOk: payload.isCameraOk,
          isWsConnected: payload.isWsConnected,
          isTooDark: payload.isTooDark,
          appVersion: payload.appVersion,
          pendingEventCount: payload.pendingEventCount,
          clockSkewSec,
          lastMotionAt: motionMs === null ? null : new Date(Math.min(motionMs, now.getTime())),
          fcmToken: payload.fcmToken ?? null,
          warnings: next,
        });
        // 끊겨 있던(첫 heartbeat 포함) 사용 중 기기가 켜지면 대상자의 운영 조건을 다시 검사합니다(F-RCP-02 7번, F-DEV-04).
        const ctx = createOutboxContext(tx);
        if (row.status === "ACTIVE" && !row.wasOnline) {
          await tryActivateRecipient(ctx, {
            recipientId: row.recipientId,
            offlineThresholdSec: config.device.offline_threshold_sec,
            trigger: "DEVICE_ONLINE",
            traceId,
          });
        }
        return { becameBelowMin: isBelowMin && !(DEVICE_STATE_KEYS.APP_VERSION_BELOW_MIN in before), now, pendingIds: ctx.pendingIds };
      });
      await deps.outbox.publishNow(pendingIds);

      if (becameBelowMin) {
        // 같은 기기는 미달로 바뀔 때 한 번만 알립니다. 올라갔다가 다시 미달이 되면 구분 값(시각)이 달라 다시 한 번 갑니다(G-32).
        await deps.sendOpsAlert({
          kind: "DEVICE_APP_VERSION_BELOW_MIN",
          subjectId: device.id,
          reason: "APP_VERSION_BELOW_MIN",
          discriminator: String(now.getTime()),
          traceId,
        });
      }
      // 토큰·기기 시각 값은 남기지 않습니다.
      logger.debug("heartbeat 수신", { traceId, deviceId: device.id, isCameraOk: payload.isCameraOk, isTooDark: payload.isTooDark });
    },
  };
}

export type HeartbeatService = ReturnType<typeof createHeartbeatService>;

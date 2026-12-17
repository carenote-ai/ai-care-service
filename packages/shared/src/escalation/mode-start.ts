import { and, eq, isNull } from "drizzle-orm";
import { devices } from "../db/schema/index.js";
import { recordIncidentEvent } from "../incident/incident-events.js";
import type { Logger } from "../logger.js";
import type { DbExecutor } from "../queue/outbox.js";
import { REALTIME_CHANNEL, type RealtimeBusMessage } from "../realtime/bus.js";
import type { RedisLike } from "../realtime/redis.js";

// 끝난 사건의 관찰을 다시 시작할 때 사건 모드를 다시 켭니다(명세 03 F-INC-07 1번 "관찰을 시작할 때 사건 모드가 꺼져 있으면 서버가 다시 시작", 이슈 #135).
// 긴급 워커·DLQ 처리기처럼 기기 연결이 없는 프로그램이 씁니다. 대상자의 사용 중인 감지 기기 모두에 `INCIDENT_MODE_START`를
// 서버 사이 전달 채널로 보내고, 기기가 붙어 있는 API 서버가 전합니다. 끊긴 기기는 같은 때 보내는 재확인 요청의 FCM `CHECK_STATE`가 깨웁니다.
// 기기가 이미 사건 모드면 같은 지시를 한 번 더 받을 뿐이라, 꺼져 있는지 따로 묻지 않고 보냅니다. 사건 이력에 `MODE_STARTED`를 한 줄 남깁니다.

export interface IncidentModeStarterDeps {
  db: DbExecutor;
  redis: RedisLike;
  logger: Logger;
}

export function createIncidentModeStarter(deps: IncidentModeStarterDeps): (input: { incidentId: string; recipientId: string; traceId: string }) => Promise<void> {
  const { db, redis, logger } = deps;
  return async ({ incidentId, recipientId, traceId }) => {
    try {
      const rows = await db
        .select({ id: devices.id })
        .from(devices)
        .where(and(eq(devices.recipientId, recipientId), eq(devices.status, "ACTIVE"), isNull(devices.revokedAt)));
      await recordIncidentEvent(db, { incidentId, kind: "MODE_STARTED", detail: { deviceCount: rows.length, reason: "CHECK_AFTER_CLOSE" } });
      if (rows.length === 0) {
        return;
      }
      const message: RealtimeBusMessage = { kind: "DEVICE_COMMAND", deviceIds: rows.map((d) => d.id), type: "INCIDENT_MODE_START", payload: { incidentId }, traceId };
      await redis.publish(REALTIME_CHANNEL, JSON.stringify(message));
    } catch (error) {
      logger.warn("사건 모드를 다시 켜지 못함", { traceId, incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  };
}

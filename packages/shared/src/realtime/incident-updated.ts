import type { IncidentStatus, Step } from "@ai-care/contracts";
import type { Logger } from "../logger.js";
import { REALTIME_CHANNEL, type RealtimeBusMessage } from "./bus.js";
import type { RedisLike } from "./redis.js";

// 사건 갱신 알림 (`INCIDENT_UPDATED`, 명세 06장 5). 사건이 새로 생기거나(`isNew`) 상태가 바뀌어 커밋된 뒤에 부릅니다.
// 사건 생성(#100), 1차 알림(#102), 타이머·2차 전이(#103), 조치(#108) 같은 상태를 바꾸는 쪽이 같은 함수를 씁니다.
// 받을 사람은 이 함수가 정하지 않습니다. 각 API 서버가 연결마다 그 사건을 볼 권한이 있는지 확인해 보냅니다.

export interface IncidentUpdatedInput {
  incidentId: string;
  /** 권한 확인에 씁니다. 화면으로 나가는 메시지에는 싣지 않습니다. */
  recipientId: string;
  status: IncidentStatus;
  step: Step | null;
  isNew: boolean;
  /** 사건이 바뀐 시각(DB 시각) */
  updatedAt: Date;
  traceId: string;
}

/** 던지지 않습니다. 알림이 가지 못해도 사건 처리는 이미 끝났으므로 오류는 로그에만 남깁니다. */
export type NotifyIncidentUpdated = (input: IncidentUpdatedInput) => Promise<void>;

export function createIncidentUpdatedNotifier(deps: { redis: Pick<RedisLike, "publish">; logger: Logger }): NotifyIncidentUpdated {
  return async (input) => {
    const message: RealtimeBusMessage = {
      kind: "INCIDENT_UPDATED",
      recipientId: input.recipientId,
      traceId: input.traceId,
      payload: {
        incidentId: input.incidentId,
        status: input.status,
        step: input.step,
        isNew: input.isNew,
        updatedAt: input.updatedAt.toISOString(),
      },
    };
    try {
      await deps.redis.publish(REALTIME_CHANNEL, JSON.stringify(message));
    } catch (error) {
      deps.logger.error("INCIDENT_UPDATED 알림을 내지 못함", {
        traceId: input.traceId,
        incidentId: input.incidentId,
        reason: error instanceof Error ? error.name : "UNKNOWN",
      });
    }
  };
}

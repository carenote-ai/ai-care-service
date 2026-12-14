import type { DeviceEvent } from "@ai-care/contracts";
import { appErrorOf, type DetectionConfig, type Logger } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { classifyLateness } from "./fall-verification.js";

// 규칙이 놓친 낙상의 섀도 모델 기록 전용 메시지 `SHADOW_FALL_RECORD` 수신 (명세 03 F-DET-02·F-DET-03, 06장 3-1, 07장 4-3, 부록 B 320번, #612).
// `[제안]`, 보안 확인 전. 저장만 합니다. 사건을 만들거나 합치지 않고, 알림·체인·119·`incident_devices`·서버 재계산을 하지 않습니다.
// 검사 순서는 다른 감지 이벤트와 같습니다: 기기 토큰·기기 ACTIVE(401) → 대상자 ACTIVE(409) → 형식(400)은 앞에서 끝났고,
// 여기서 24시간(409 EVENT_TOO_OLD, 보안 이벤트 없음) → 같은 이벤트 ID(200, 처음 응답) → 저장(201)입니다.
// 늦음은 감지 폰의 두 시각 차이(`sentAt` − `exceededAt`)로 셉니다. 서버 시각으로 앞서도 거부하지 않습니다.
// 낙상 거부 처리(기기 경고 `FALL_EVENT_REJECTED`·운영 알림)는 하지 않습니다. 받지 않아도 잃는 낙상 기록이 없기 때문입니다(06장 3-1).
// 로그에는 기기·이벤트 ID와 결과만 남기고 점수·모델 버전은 남기지 않습니다.

type ShadowFallRecordEvent = Extract<DeviceEvent, { type: "SHADOW_FALL_RECORD" }>;

export interface ShadowFallRecordDeps {
  db: NodePgDatabase<typeof schema>;
  config: Pick<DetectionConfig, "alert">;
  logger: Logger;
}

export interface ShadowFallRecordDevice {
  id: string;
  recipientId: string;
}

/** 처음 저장하면 201, 같은 이벤트 ID를 다시 받으면 200과 처음 응답(06장 3-1). */
export interface ShadowFallRecordResult {
  statusCode: 200 | 201;
  data: { recorded: true };
}

export function createShadowFallRecordService(deps: ShadowFallRecordDeps) {
  const { db, config, logger } = deps;

  return {
    async receive(device: ShadowFallRecordDevice, event: ShadowFallRecordEvent, traceId: string): Promise<ShadowFallRecordResult> {
      const { exceededAt, shadowModel } = event.payload;
      const lateness = classifyLateness(event.sentAt, exceededAt, config.alert.stale_message_min);
      if (lateness.kind === "TOO_OLD") {
        logger.info("섀도 낙상 기록이 24시간을 넘어 받지 않음", { traceId, deviceId: device.id, eventId: event.eventId, lateBySec: lateness.lateBySec });
        throw appErrorOf("EVENT_TOO_OLD");
      }
      // 같은 이벤트 ID는 `event_id` 유일 조건으로 한 행만 남깁니다(07장 4-3). 동시에 두 번 와도 하나만 201입니다.
      const inserted = await db
        .insert(schema.shadowFallRecords)
        .values({
          eventId: event.eventId,
          deviceId: device.id,
          recipientId: device.recipientId,
          exceededAt: new Date(exceededAt),
          sentAt: new Date(event.sentAt),
          receivedAt: sql`now()`,
          modelVersion: shadowModel.version,
          score: shadowModel.score,
          configVersion: event.configVersion,
        })
        .onConflictDoNothing({ target: schema.shadowFallRecords.eventId })
        .returning({ id: schema.shadowFallRecords.id });
      const isNew = inserted.length > 0;
      logger.info(isNew ? "섀도 낙상 기록 저장" : "이미 받은 섀도 낙상 기록", { traceId, deviceId: device.id, eventId: event.eventId });
      return { statusCode: isNew ? 201 : 200, data: { recorded: true } };
    },
  };
}

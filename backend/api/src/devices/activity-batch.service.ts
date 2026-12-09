import type { ActivityBucket, DeviceEvent } from "@ai-care/contracts";
import type { Logger } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

// 활동 요약 `ACTIVITY_BATCH` 수신 (명세 03 F-DET-06 1~3번, 이슈 #380 할 일 1).
// (`device_id`, `hour_start`) 유일 제약으로 같은 묶음은 한 행만 남깁니다. 다시 받아도 성공(200)으로 답해 감지 앱이 지우게 합니다.
// 1분 칸은 contracts의 다섯 값만 저장합니다. 관절 좌표·영상처럼 형식에 없는 필드가 섞여 와도 저장하지 않습니다(F-DET-06 2번).
// 집계(대상자·날짜별 자세 시간, 여러 카메라 1분 규칙)는 일일 리포트를 만들 때 합니다(`@ai-care/shared/reports`).

type ActivityBatchEvent = Extract<DeviceEvent, { type: "ACTIVITY_BATCH" }>;

export interface ActivityBatchDeps {
  db: NodePgDatabase<typeof schema>;
  logger: Logger;
}

export interface ActivityBatchDevice {
  id: string;
  recipientId: string;
}

/** 처음 저장하면 201, 같은 기기·같은 시각의 묶음이 이미 있으면 200. 응답 본문은 없습니다. */
export interface ActivityBatchResult {
  statusCode: 200 | 201;
  data: null;
}

/** 형식에 있는 다섯 값만 남깁니다. */
function pickBucket(bucket: ActivityBucket): ActivityBucket {
  return {
    standingSec: bucket.standingSec,
    sittingSec: bucket.sittingSec,
    lyingSec: bucket.lyingSec,
    absentSec: bucket.absentSec,
    activityIndex: bucket.activityIndex,
  };
}

export function createActivityBatchService(deps: ActivityBatchDeps) {
  const { db, logger } = deps;

  return {
    async receive(device: ActivityBatchDevice, event: ActivityBatchEvent, traceId: string): Promise<ActivityBatchResult> {
      const { hourStart, buckets, cancelledFallCandidates } = event.payload;
      const inserted = await db
        .insert(schema.activityBatches)
        .values({
          deviceId: device.id,
          recipientId: device.recipientId,
          hourStart: new Date(hourStart),
          buckets: buckets.map(pickBucket),
          cancelledFallCandidates,
        })
        .onConflictDoNothing({ target: [schema.activityBatches.deviceId, schema.activityBatches.hourStart] })
        .returning({ id: schema.activityBatches.id });
      const isNew = inserted.length > 0;
      logger.info(isNew ? "활동 요약 저장" : "이미 받은 활동 요약", { traceId, deviceId: device.id, hourStart });
      return { statusCode: isNew ? 201 : 200, data: null };
    },
  };
}

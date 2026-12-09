import type { ActivityBucket, DeviceEvent } from "@ai-care/contracts";
import { validationFailed, type DetectionConfig, type Logger } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import * as repo from "./device-events.repository.js";

// 활동 요약 `ACTIVITY_BATCH` 수신 (명세 03 F-DET-06 1~3번, 이슈 #380 할 일 1).
// (`device_id`, `hour_start`) 유일 제약으로 같은 묶음은 한 행만 남깁니다. 다시 받아도 성공(200)으로 답해 감지 앱이 지우게 합니다.
// 1분 칸은 contracts의 다섯 값만 저장합니다. 관절 좌표·영상처럼 형식에 없는 필드가 섞여 와도 저장하지 않습니다(F-DET-06 2번).
// contracts는 0 이상만 보므로, 말이 안 되는 값은 여기서 400 `VALIDATION_FAILED`로 돌려보내고 저장하지 않습니다(PR #386 검토 1).
//   - 1분 칸의 네 초(서 있음·앉음·누움·화면에 없음) 합 ≤ 60, 활동량 지수 ≤ 1 (F-DET-06 2번 "0~1")
//   - `hourStart`는 정각(분·초·밀리초 0)
//   - 묶음이 끝나는 시각(`hourStart` + `device.landmark_batch_interval_min`) ≤ 서버 시각 + `device.clock_skew_max_sec`
//   - 묶음이 끝난 지 `ACTIVITY_BATCH_RETRY_HOURS`(+ 허용 차이)를 넘지 않음. 감지 앱은 실패한 묶음을 24시간까지 다시 보냅니다(F-DET-06 4번)
// 집계(대상자·날짜별 자세 시간, 여러 카메라 1분 규칙)는 일일 리포트를 만들 때 합니다(`@ai-care/shared/reports`).

type ActivityBatchEvent = Extract<DeviceEvent, { type: "ACTIVITY_BATCH" }>;

export interface ActivityBatchDeps {
  db: NodePgDatabase<typeof schema>;
  config: Pick<DetectionConfig, "device">;
  logger: Logger;
}

/** 감지 앱이 보내지 못한 묶음을 보관했다가 다시 보내는 시간(명세 03 F-DET-06 4번 `[제안]`). 설정 파일에 키가 없어 여기 둡니다. */
export const ACTIVITY_BATCH_RETRY_HOURS = 24;

const SEC_PER_MINUTE = 60;
const MINUTE_MS = SEC_PER_MINUTE * 1000;
const HOUR_MS = 60 * MINUTE_MS;
/** 활동량 지수의 범위 상한(F-DET-06 2번 "0~1"). */
const ACTIVITY_INDEX_MAX = 1;

type FieldIssue = { field: string; reason: string };

/** contracts 형식을 지난 묶음의 값 범위와 시각을 봅니다. 문제가 없으면 빈 배열입니다. */
export function checkActivityBatch(event: ActivityBatchEvent, now: Date, config: Pick<DetectionConfig, "device">): FieldIssue[] {
  const issues: FieldIssue[] = [];
  const { hourStart, buckets } = event.payload;
  buckets.forEach((bucket, index) => {
    if (bucket.standingSec + bucket.sittingSec + bucket.lyingSec + bucket.absentSec > SEC_PER_MINUTE) {
      issues.push({ field: `payload.buckets.${index}`, reason: "SECONDS_OVER_MINUTE" });
    }
    if (bucket.activityIndex > ACTIVITY_INDEX_MAX) {
      issues.push({ field: `payload.buckets.${index}.activityIndex`, reason: "OUT_OF_RANGE" });
    }
  });
  const start = new Date(hourStart).getTime();
  if (start % HOUR_MS !== 0) {
    issues.push({ field: "payload.hourStart", reason: "NOT_ON_THE_HOUR" });
  }
  const end = start + config.device.landmark_batch_interval_min * MINUTE_MS;
  const skewMs = config.device.clock_skew_max_sec * 1000;
  if (end > now.getTime() + skewMs) {
    issues.push({ field: "payload.hourStart", reason: "IN_FUTURE" });
  } else if (end < now.getTime() - ACTIVITY_BATCH_RETRY_HOURS * HOUR_MS - skewMs) {
    issues.push({ field: "payload.hourStart", reason: "TOO_OLD" });
  }
  return issues;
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
  const { db, config, logger } = deps;

  return {
    async receive(device: ActivityBatchDevice, event: ActivityBatchEvent, traceId: string): Promise<ActivityBatchResult> {
      const { hourStart, buckets, cancelledFallCandidates } = event.payload;
      // 기기 시계는 믿지 않고 DB 시각으로 봅니다(heartbeat와 같음). 입력값은 담지 않고 필드와 사유만 돌려줍니다.
      const issues = checkActivityBatch(event, await repo.dbNow(db), config);
      if (issues.length > 0) {
        logger.warn("활동 요약 값이 범위를 벗어나 받지 않음", { traceId, deviceId: device.id, reasons: [...new Set(issues.map((issue) => issue.reason))] });
        throw validationFailed(issues);
      }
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

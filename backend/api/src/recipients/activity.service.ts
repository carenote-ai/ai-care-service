import type { RecipientActivity } from "@ai-care/contracts";
import type { DetectionConfig } from "@ai-care/shared";
import { kstDateKey } from "@ai-care/shared/incident";
import { schema } from "@ai-care/shared/db";
import { summarizeActivity } from "@ai-care/shared/reports";
import { and, asc, eq, gt, gte, lt, min } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { assertRecipientAccess, type RecipientActor } from "../auth/assignment.js";

// `GET /recipients/{recipientId}/activity` (명세 02 F-RCP-05, 05장 `ST-040` 활동 탭, 이슈 #120).
// 역할(담당자)은 라우터가, 배정 확인은 이 서비스가 합니다. 분 단위 자료를 합치는 방법은 일일 리포트와 같은 함수를 씁니다(F-DET-06 3번).

const { activityBatches, deviceHeartbeats, devices } = schema;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * 시(0~23)마다 끊긴 구간이 걸치는지. 끊긴 구간은 앞 heartbeat에서 `thresholdMs`가 지난 때부터 다음 heartbeat까지입니다(F-DEV-04).
 * 다 지나지 않은 시와, 첫 기기를 등록하기 전(`sinceMs`)은 끊김으로 보지 않습니다. `times`는 오름차순입니다.
 */
export function disconnectedHours(times: readonly number[], input: { dayStart: number; at: number; sinceMs: number; thresholdMs: number }): boolean[] {
  const { dayStart, at, sinceMs, thresholdMs } = input;
  const edges = [dayStart - thresholdMs, ...times, Math.min(at, dayStart + DAY_MS)];
  const gaps = edges.slice(1).flatMap((next, index) => {
    const from = Math.max(edges[index]! + thresholdMs, sinceMs);
    return from < next ? [[from, next] as const] : [];
  });
  return Array.from({ length: 24 }, (_, hour) => {
    const start = dayStart + hour * HOUR_MS;
    const end = start + HOUR_MS;
    return end <= at && gaps.some(([from, to]) => from < end && to > start);
  });
}

export function createActivityService(deps: { db: NodePgDatabase<typeof schema>; config: DetectionConfig; now?: () => Date }) {
  const { db, config } = deps;
  const thresholdMs = config.device.offline_threshold_sec * 1000;

  /** heartbeat 이력으로 끊긴 시를 고릅니다. 이력을 지운 날짜(`retention.heartbeat_day`)와 기기가 없던 때는 판정하지 않습니다. */
  async function disconnectedOf(recipientId: string, dayStart: number, at: number): Promise<boolean[]> {
    const [first] = await db.select({ at: min(devices.createdAt) }).from(devices).where(eq(devices.recipientId, recipientId));
    const isPurged = dayStart < at - config.retention.heartbeat_day * DAY_MS;
    if (!first?.at || isPurged) return Array<boolean>(24).fill(false);
    const rows = await db
      .select({ receivedAt: deviceHeartbeats.receivedAt })
      .from(deviceHeartbeats)
      .innerJoin(devices, eq(devices.id, deviceHeartbeats.deviceId))
      .where(
        and(
          eq(devices.recipientId, recipientId),
          gte(deviceHeartbeats.receivedAt, new Date(dayStart - thresholdMs)),
          lt(deviceHeartbeats.receivedAt, new Date(Math.min(at, dayStart + DAY_MS))),
        ),
      )
      .orderBy(asc(deviceHeartbeats.receivedAt));
    return disconnectedHours(
      rows.map((row) => row.receivedAt.getTime()),
      { dayStart, at, sinceMs: new Date(first.at).getTime(), thresholdMs },
    );
  }
  const now = deps.now ?? (() => new Date());

  return {
    async get(actor: RecipientActor, recipientId: string, requestedDate?: string): Promise<RecipientActivity> {
      await assertRecipientAccess(db, actor, recipientId);
      const at = now();
      const date = requestedDate ?? kstDateKey(at).replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
      const dayStart = new Date(`${date}T00:00:00+09:00`).getTime();
      // 전날 23시대에 시작해 0시를 넘는 묶음도 읽습니다. 폐기한 기기의 그날 기록도 셉니다.
      const rows = await db
        .select({
          deviceId: activityBatches.deviceId,
          cameraLabel: devices.label,
          location: devices.location,
          hourStart: activityBatches.hourStart,
          buckets: activityBatches.buckets,
        })
        .from(activityBatches)
        .innerJoin(devices, eq(devices.id, activityBatches.deviceId))
        .where(
          and(
            eq(activityBatches.recipientId, recipientId),
            gt(activityBatches.hourStart, new Date(dayStart - HOUR_MS)),
            lt(activityBatches.hourStart, new Date(dayStart + DAY_MS)),
          ),
        )
        .orderBy(asc(activityBatches.hourStart), asc(activityBatches.deviceId));

      const summary = summarizeActivity(date, rows);
      const disconnected = await disconnectedOf(recipientId, dayStart, at.getTime());
      const cameraOf = new Map(rows.map((row) => [row.deviceId, row]));
      return {
        date,
        postureMinutes: summary.postureMinutes,
        cameras: [...summary.activeMinutes]
          .sort(([a, am], [b, bm]) => bm - am || a.localeCompare(b))
          .map(([deviceId, activeMinutes]) => {
            const camera = cameraOf.get(deviceId)!;
            return { deviceId, location: camera.location, label: camera.cameraLabel, activeMinutes };
          }),
        hourly: disconnected.map((isDisconnected, hour) => ({ hour, activityIndex: summary.hourlyActivity.get(hour) ?? null, isDisconnected })),
      };
    },
  };
}

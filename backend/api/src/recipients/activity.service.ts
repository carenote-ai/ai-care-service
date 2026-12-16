import type { RecipientActivity } from "@ai-care/contracts";
import { kstDateKey } from "@ai-care/shared/incident";
import { schema } from "@ai-care/shared/db";
import { summarizeActivity } from "@ai-care/shared/reports";
import { and, asc, eq, gt, lt } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { assertRecipientAccess, type RecipientActor } from "../auth/assignment.js";

// `GET /recipients/{recipientId}/activity` (명세 02 F-RCP-05, 05장 `ST-040` 활동 탭, 이슈 #120).
// 역할(담당자)은 라우터가, 배정 확인은 이 서비스가 합니다. 분 단위 자료를 합치는 방법은 일일 리포트와 같은 함수를 씁니다(F-DET-06 3번).

const { activityBatches, devices } = schema;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export function createActivityService(deps: { db: NodePgDatabase<typeof schema>; now?: () => Date }) {
  const { db } = deps;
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
        hourly: Array.from({ length: 24 }, (_, hour) => {
          const activityIndex = summary.hourlyActivity.get(hour) ?? null;
          const isElapsed = dayStart + (hour + 1) * HOUR_MS <= at.getTime();
          return { hour, activityIndex, isDisconnected: isElapsed && activityIndex === null };
        }),
      };
    },
  };
}

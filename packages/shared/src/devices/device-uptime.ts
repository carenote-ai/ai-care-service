import { and, asc, eq, exists, gte, inArray, lt, or } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DbExecutor } from "../queue/index.js";

// 카메라별 가동률과 감지 가능 시간 (명세 02 F-DEV-04 5번과 "감지 불가(어두움)", 이슈 #99 할 일 4, G-46). 일일 리포트(#116)가 부릅니다.
// - 가동률: 하루 24시간 중 heartbeat가 있던 분의 비율. 서버가 꺼져 있던 시간(`excludedRanges`)은 분모에서 뺍니다(개발 환경, 12/1 결정).
// - 감지 가능 시간: heartbeat가 있고 카메라가 정상이며 어둡지 않은 분의 합. 가동률과 따로 셉니다.
//   "사람 없음"은 감지 불가(어두움)가 아니므로 세지 않습니다. 어두움은 heartbeat 이력의 `is_too_dark`로만 셉니다.
// 한 분에 heartbeat가 여러 건이면 그 분의 마지막 것으로 정합니다.

const { deviceHeartbeats, devices } = schema;

const MINUTE_MS = 60_000;

export interface TimeRange {
  /** 포함 */
  from: Date;
  /** 미포함 */
  to: Date;
}

export interface DeviceDayStats {
  deviceId: string;
  /** 계산한 하루의 분 수(보통 1440) */
  totalMinutes: number;
  /** 서버가 꺼져 있던 시간이라 분모에서 뺀 분 수 */
  excludedMinutes: number;
  /** heartbeat가 있던 분 수(제외한 분은 세지 않음) */
  heartbeatMinutes: number;
  /** heartbeat가 있고 카메라가 정상이며 어둡지 않은 분 수 */
  detectableMinutes: number;
  /** `heartbeatMinutes / (totalMinutes - excludedMinutes)`. 분모가 0이면 null */
  uptimeRatio: number | null;
  detectableRatio: number | null;
}

/** 하루(또는 `[dayStart, dayEnd)`)의 기기 한 대 가동률과 감지 가능 시간. 시각은 모두 DB에 저장된 수신 시각입니다. */
export async function computeDeviceDayStats(
  db: DbExecutor,
  input: { deviceId: string; dayStart: Date; dayEnd?: Date; excludedRanges?: readonly TimeRange[] },
): Promise<DeviceDayStats> {
  const dayStart = alignToMinute(input.dayStart);
  const dayEnd = input.dayEnd ?? new Date(dayStart.getTime() + 24 * 60 * MINUTE_MS);
  const totalMinutes = Math.max(0, Math.round((dayEnd.getTime() - dayStart.getTime()) / MINUTE_MS));

  const excluded = new Set<number>();
  for (const range of input.excludedRanges ?? []) {
    // 구간은 [마지막 신호, 다시 켠 뒤 첫 신호)입니다. 두 신호가 속한 분은 서버가 살아 있던 분이라 빼지 않고 그 사이 분만 뺍니다.
    const first = Math.max(0, Math.floor((range.from.getTime() - dayStart.getTime()) / MINUTE_MS) + 1);
    const last = Math.min(totalMinutes, Math.floor((range.to.getTime() - dayStart.getTime()) / MINUTE_MS));
    for (let minute = first; minute < last; minute += 1) {
      excluded.add(minute);
    }
  }

  const rows = await db
    .select({ receivedAt: deviceHeartbeats.receivedAt, isCameraOk: deviceHeartbeats.isCameraOk, isTooDark: deviceHeartbeats.isTooDark })
    .from(deviceHeartbeats)
    .where(and(eq(deviceHeartbeats.deviceId, input.deviceId), gte(deviceHeartbeats.receivedAt, dayStart), lt(deviceHeartbeats.receivedAt, dayEnd)))
    .orderBy(asc(deviceHeartbeats.receivedAt));

  const lastInMinute = new Map<number, { isCameraOk: boolean; isTooDark: boolean }>();
  for (const row of rows) {
    const minute = Math.floor((row.receivedAt.getTime() - dayStart.getTime()) / MINUTE_MS);
    if (!excluded.has(minute)) {
      lastInMinute.set(minute, { isCameraOk: row.isCameraOk, isTooDark: row.isTooDark });
    }
  }

  const heartbeatMinutes = lastInMinute.size;
  const detectableMinutes = [...lastInMinute.values()].filter((state) => state.isCameraOk && !state.isTooDark).length;
  const denominator = totalMinutes - excluded.size;
  return {
    deviceId: input.deviceId,
    totalMinutes,
    excludedMinutes: excluded.size,
    heartbeatMinutes,
    detectableMinutes,
    uptimeRatio: denominator > 0 ? heartbeatMinutes / denominator : null,
    detectableRatio: denominator > 0 ? detectableMinutes / denominator : null,
  };
}

/**
 * 대상자의 기기(카메라)마다 하루 통계를 냅니다. 일일 리포트(#116)가 부릅니다.
 * 지금 활성인 기기에 더해, 그날 heartbeat가 있던 기기와 `includeDeviceIds`(그날 활동 묶음을 보낸 기기)도 넣습니다.
 * 그날 뒤에 폐기하거나 바꾼 카메라의 그날 기록이 빠지지 않게 하기 위해서입니다.
 */
export async function computeRecipientDayStats(
  db: DbExecutor,
  input: { recipientId: string; dayStart: Date; dayEnd?: Date; excludedRanges?: readonly TimeRange[]; includeDeviceIds?: readonly string[] },
): Promise<Array<DeviceDayStats & { label: string }>> {
  const dayStart = alignToMinute(input.dayStart);
  const dayEnd = input.dayEnd ?? new Date(dayStart.getTime() + 24 * 60 * MINUTE_MS);
  const hasHeartbeat = db
    .select({ id: deviceHeartbeats.id })
    .from(deviceHeartbeats)
    .where(and(eq(deviceHeartbeats.deviceId, devices.id), gte(deviceHeartbeats.receivedAt, dayStart), lt(deviceHeartbeats.receivedAt, dayEnd)));
  const cameras = await db
    .select({ id: devices.id, label: devices.label })
    .from(devices)
    .where(
      and(
        eq(devices.recipientId, input.recipientId),
        or(eq(devices.status, "ACTIVE"), exists(hasHeartbeat), inArray(devices.id, [...(input.includeDeviceIds ?? [])])),
      ),
    )
    .orderBy(asc(devices.createdAt), asc(devices.id));
  const result: Array<DeviceDayStats & { label: string }> = [];
  for (const camera of cameras) {
    const stats = await computeDeviceDayStats(db, { ...input, deviceId: camera.id });
    result.push({ ...stats, label: camera.label });
  }
  return result;
}

function alignToMinute(at: Date): Date {
  return new Date(Math.floor(at.getTime() / MINUTE_MS) * MINUTE_MS);
}

import type { ActivityBucket } from "@ai-care/contracts";
import type { ApiClient, EventResult } from "./api.js";
import { buildActivityBatchEvent } from "./events.js";
import type { Clock } from "./scenarios.js";

// 활동 요약 `ACTIVITY_BATCH` 보내기 (이슈 #380 할 일 3, 명세 03 F-DET-06).
// 감지 앱은 1시간마다 1분 단위 60칸을 보냅니다. 시뮬레이터는 지금 시각 바로 앞의 끝난 1시간부터 거슬러 몇 시간분을 한 번에 보냅니다.
// 칸 값은 카메라마다 정해 둔 고정 모양이라 몇 번을 보내도 같습니다. 서버는 같은 기기·같은 시각 묶음을 한 번만 저장하므로 다시 보내도 늘지 않습니다.

type Posture = "STANDING" | "SITTING" | "LYING" | "ABSENT";

/** 분 범위 [from, to)의 자세. 사람이 보인 1분은 60초 모두 그 자세, `ABSENT`는 60초 모두 화면에 없음입니다. */
interface Segment {
  from: number;
  to: number;
  posture: Posture;
  /** 그 자세로 보인 초(기본 60). 나머지는 화면에 없음입니다. */
  visibleSec?: number;
}

/** 시연용 모양. 자세별 활동량 지수는 화면을 그럴듯하게 하려는 가짜 값입니다(감지 기준값이 아님). */
const ACTIVITY_INDEX: Record<Posture, number> = { STANDING: 0.6, SITTING: 0.2, LYING: 0.05, ABSENT: 0 };

export type ActivityProfileName = "bedroom" | "livingRoom" | "mixed";

/**
 * 카메라별 1시간 모양.
 * - 안방: 앞 20분 누움, 다음 10분 앉음, 뒤 30분 화면에 없음
 * - 거실: 25~29분은 안방과 같이 앉은 모습이 30초씩 보임(같은 1분을 두 카메라가 봄 → 서버는 더 오래 보인 안방 1대만 셈),
 *         35~49분 앉음, 50~54분 서 있음, 나머지는 화면에 없음
 * - mixed: 기기 하나만 보낼 때. 서 있음·앉음·누움·화면에 없음이 모두 들어 있음
 * 안방·거실 둘을 합친 1시간: 누움 20분, 앉음 25분, 서 있음 5분, 화면에 없음 10분.
 */
export const ACTIVITY_PROFILES: Record<ActivityProfileName, readonly Segment[]> = {
  bedroom: [
    { from: 0, to: 20, posture: "LYING" },
    { from: 20, to: 30, posture: "SITTING" },
    { from: 30, to: 60, posture: "ABSENT" },
  ],
  livingRoom: [
    { from: 0, to: 25, posture: "ABSENT" },
    { from: 25, to: 30, posture: "SITTING", visibleSec: 30 },
    { from: 30, to: 35, posture: "ABSENT" },
    { from: 35, to: 50, posture: "SITTING" },
    { from: 50, to: 55, posture: "STANDING" },
    { from: 55, to: 60, posture: "ABSENT" },
  ],
  mixed: [
    { from: 0, to: 15, posture: "STANDING" },
    { from: 15, to: 35, posture: "SITTING" },
    { from: 35, to: 45, posture: "LYING" },
    { from: 45, to: 60, posture: "ABSENT" },
  ],
};

const MINUTES_PER_HOUR = 60;
const SEC_PER_MINUTE = 60;
const HOUR_MS = MINUTES_PER_HOUR * SEC_PER_MINUTE * 1000;

function bucketOf(segment: Segment): ActivityBucket {
  const visible = segment.posture === "ABSENT" ? 0 : (segment.visibleSec ?? SEC_PER_MINUTE);
  return {
    standingSec: segment.posture === "STANDING" ? visible : 0,
    sittingSec: segment.posture === "SITTING" ? visible : 0,
    lyingSec: segment.posture === "LYING" ? visible : 0,
    absentSec: SEC_PER_MINUTE - visible,
    activityIndex: visible === 0 ? 0 : ACTIVITY_INDEX[segment.posture],
  };
}

/** 모양을 1분 단위 60칸으로 펼칩니다. */
export function buildActivityBuckets(profile: ActivityProfileName): ActivityBucket[] {
  const segments = ACTIVITY_PROFILES[profile];
  return Array.from({ length: MINUTES_PER_HOUR }, (_, minute) => {
    const segment = segments.find((entry) => minute >= entry.from && minute < entry.to);
    return bucketOf(segment ?? { from: minute, to: minute + 1, posture: "ABSENT" });
  });
}

/** 지금 시각 바로 앞의 끝난 1시간부터 거슬러 `hours`개의 시작 시각(정각, 오래된 것부터). 1시간 경계는 한국 시간과 UTC가 같습니다. */
export function recentHourStarts(now: Date, hours: number): Date[] {
  const currentHour = Math.floor(now.getTime() / HOUR_MS) * HOUR_MS;
  return Array.from({ length: hours }, (_, i) => new Date(currentHour - (hours - i) * HOUR_MS));
}

export interface ActivityTarget {
  /** 로그 줄 앞에 붙이는 이름 */
  label: string;
  api: ApiClient;
  profile: ActivityProfileName;
}

const failureText = (result: EventResult) => `HTTP ${result.status}${result.errorCode ? `, ${result.errorCode}` : ""}`;

/** 기기마다 지난 `hours`시간분의 묶음을 차례로 보냅니다. 한 묶음이 실패해도 나머지는 보냅니다. 같은 묶음을 서버가 이미 받았으면 200입니다. */
export async function runActivityBatches(
  deps: { clock: Pick<Clock, "now">; log: (line: string) => void; signal?: AbortSignal | undefined },
  targets: readonly ActivityTarget[],
  options: { hours: number; configVersion?: string | undefined },
): Promise<{ sent: number; failed: number }> {
  const now = deps.clock.now();
  const hourStarts = recentHourStarts(now, options.hours);
  let sent = 0;
  let failed = 0;
  for (const target of targets) {
    const buckets = buildActivityBuckets(target.profile);
    for (const hourStart of hourStarts) {
      if (deps.signal?.aborted) {
        return { sent, failed };
      }
      const result = await target.api.postEvent(buildActivityBatchEvent({ now: deps.clock.now(), hourStart, buckets, configVersion: options.configVersion }));
      const at = hourStart.toISOString();
      if (result.isOk) {
        sent += 1;
        deps.log(`[${target.label}] 활동 요약 ${at} 보냄 (HTTP ${result.status}${result.status === 200 ? ", 이미 받은 묶음" : ""})`);
      } else {
        failed += 1;
        deps.log(`[${target.label}] 활동 요약 ${at}를 서버가 받지 않음 (${failureText(result)})`);
      }
    }
  }
  return { sent, failed };
}

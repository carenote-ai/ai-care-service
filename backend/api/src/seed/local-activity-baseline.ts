import { schema as t } from "@ai-care/shared/db";
import { SEED_IDS } from "./ids.js";
import type { SeedDeps } from "./seed.js";

// 로컬 확인용 평소 대비 활동 요약 (#189, 명세 04 F-RPT-11). 가상대상자01(`TEST-S01`) 안방 카메라에 1시간 묶음을 넣습니다.
// 서버는 24시간이 지난 묶음을 받지 않아(03 F-DET-06 4번) 이벤트 시뮬레이터로는 지난 7일치를 보낼 수 없어서 DB에 바로 넣습니다.
// 날짜는 실행한 날(한국 시간) 기준입니다: 8일 전 ~ 2일 전(7일)은 하루 누움 100분, 어제는 250분(평균의 2.5배)이라
// 정기 작업(F-OPS-04)이 어제 보고서를 만들면 평소 대비 비교와 `LYING_DOUBLED`가 나옵니다. 그보다 앞 날짜의 보고서는 "비교 자료 부족"입니다.
// 로컬 진입점(`src/db/seed.ts`)만 부릅니다. 운영 시연 시드(`demo.ts`)도 부르는 `runSeed`에는 넣지 않습니다.
// (기기, 시작 시각)이 유일하고 `ON CONFLICT DO NOTHING`이라 같은 날 두 번 실행해도 중복되지 않고, 이미 있는 묶음은 고치지 않습니다.

/** 비교 기간 7일 + 그날(어제) */
const SEED_DAYS = 8;
/** 하루에 넣는 시간: 09~18시(10시간) */
const HOURS = Array.from({ length: 10 }, (_, i) => 9 + i);
/** 한 시간 안의 누움 분: 평소 10분(하루 100분), 어제 25분(하루 250분) */
const LYING_MIN_USUAL = 10;
const LYING_MIN_YESTERDAY = 25;

const DAY_MS = 24 * 60 * 60 * 1000;

/** 실행 시각의 한국 시간 날짜(`YYYY-MM-DD`) */
function kstDate(now: Date): string {
  return new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function addDays(date: string, delta: number): string {
  return new Date(new Date(`${date}T00:00:00Z`).getTime() + delta * DAY_MS).toISOString().slice(0, 10);
}

/** 한 시간 묶음: 앞 `lyingMin`분은 누움, 다음 30분은 앉음, 나머지는 서 있음. */
function buckets(lyingMin: number) {
  return Array.from({ length: 60 }, (_, minute) => {
    const lying = minute < lyingMin;
    const sitting = !lying && minute < lyingMin + 30;
    return { standingSec: lying || sitting ? 0 : 60, sittingSec: sitting ? 60 : 0, lyingSec: lying ? 60 : 0, absentSec: 0, activityIndex: lying ? 0.05 : sitting ? 0.2 : 0.5 };
  });
}

/** 넣을 날짜(오래된 날짜부터): 어제에서 `SEED_DAYS`일 거슬러 올라갑니다. 마지막이 어제입니다. */
export function activityBaselineDates(now: Date): string[] {
  const today = kstDate(now);
  return Array.from({ length: SEED_DAYS }, (_, i) => addDays(today, i - SEED_DAYS));
}

export async function runLocalActivityBaseline({ db }: Pick<SeedDeps, "db">, now = new Date()): Promise<{ inserted: number; dates: string[] }> {
  const dates = activityBaselineDates(now);
  const yesterday = dates[dates.length - 1];
  const rows = dates.flatMap((date) =>
    HOURS.map((hour) => ({
      deviceId: SEED_IDS.devices.bedroom,
      recipientId: SEED_IDS.recipient,
      hourStart: new Date(`${date}T${String(hour).padStart(2, "0")}:00:00+09:00`),
      buckets: buckets(date === yesterday ? LYING_MIN_YESTERDAY : LYING_MIN_USUAL),
    })),
  );
  const inserted = await db.insert(t.activityBatches).values(rows).onConflictDoNothing().returning({ id: t.activityBatches.id });
  return { inserted: inserted.length, dates };
}

import { sql } from "drizzle-orm";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import type { OutboxDatabase } from "../queue/outbox.js";

// 푸시 전달 성공률 감시 (명세 01장 8, 이슈 #98 할 일 8번, G-23).
// `alert.push_fail_window_min`마다 직전 시간 칸의 발송 결과(`notification_events`의 `SENT`·`FAILED`)를 세어,
// 실패율이 `alert.push_fail_rate_pct`를 넘으면 그 칸에 운영 알림을 한 번 보냅니다. 칸은 시각에 맞춰 자르므로
// 워커가 여러 대여도 중복 방지 키(칸 시작 시각)가 같습니다. 시각은 DB 시각(`recorded_at`, `now()`)만 씁니다.

export interface PushFailureMonitorDeps {
  db: Pick<OutboxDatabase, "execute">;
  alert: { push_fail_window_min: number; push_fail_rate_pct: number };
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
}

/** 직전에 끝난 시간 칸 하나를 확인합니다. */
export async function checkPushFailureRate(deps: PushFailureMonitorDeps): Promise<void> {
  const windowSec = deps.alert.push_fail_window_min * 60;
  const result = await deps.db.execute<{ window_start: string; total: string; failed: string }>(sql`
    with bounds as (
      select floor(extract(epoch from now()) / ${windowSec}::int) * ${windowSec}::int as window_end
    )
    select
      (bounds.window_end - ${windowSec}::int)::bigint as window_start,
      count(e.id) as total,
      count(e.id) filter (where e.status = 'FAILED') as failed
    from bounds
    left join notification_events e
      on e.status in ('SENT', 'FAILED')
      and e.recorded_at >= to_timestamp(bounds.window_end - ${windowSec}::int)
      and e.recorded_at < to_timestamp(bounds.window_end)
    group by bounds.window_end
  `);
  const row = result.rows[0];
  const total = Number(row?.total ?? 0);
  const failed = Number(row?.failed ?? 0);
  if (!row || total === 0 || failed * 100 <= total * deps.alert.push_fail_rate_pct) {
    return;
  }
  deps.logger.warn("푸시 발송 실패율이 기준을 넘음", { total, failed });
  await deps.sendOpsAlert({ kind: "PUSH_FAIL_RATE_HIGH", reason: "PUSH_FAILED", discriminator: String(row.window_start) });
}

/** 시간 칸이 끝날 때마다 확인합니다. */
export function startPushFailureMonitor(deps: PushFailureMonitorDeps): { stop(): Promise<void> } {
  const windowMs = deps.alert.push_fail_window_min * 60_000;
  let timer: NodeJS.Timeout | undefined;
  let current: Promise<void> = Promise.resolve();
  let isStopped = false;
  const schedule = (): void => {
    // 칸 경계를 1초 지난 때. DB와 시계가 조금 달라도 다음 칸에서 한 칸씩 확인합니다.
    timer = setTimeout(() => {
      current = checkPushFailureRate(deps)
        .catch((error: unknown) => {
          deps.logger.error("푸시 실패율 확인 실패", { reason: error instanceof Error ? error.name : "UNKNOWN" });
        })
        .finally(() => {
          if (!isStopped) {
            schedule();
          }
        });
    }, windowMs - (Date.now() % windowMs) + 1000);
    timer.unref();
  };
  schedule();
  return {
    async stop() {
      isStopped = true;
      clearTimeout(timer);
      await current;
    },
  };
}

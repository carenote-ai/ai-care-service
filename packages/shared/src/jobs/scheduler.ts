import type { Logger } from "../logger.js";
import { isPastDailyBatchTime, kstDateOf, msUntilNextDailyBatch } from "./schedule-time.js";

// 하루 한 번 도는 정기 작업의 스케줄러 (명세 02 F-OPS-04 2·4번, 이슈 #153 할 일 2·6·7).
// 켜질 때 한 번, 그 뒤 다음 배치 시각마다 깨어 오늘(한국 시간)의 배치 시각이 지났으면 작업을 차례로 부릅니다.
// 그 시각에 서버가 꺼져 있었으면 켜질 때 도는 것으로 보충됩니다. 같은 날 두 번 실행하지 않는 일은 각 작업의 `job_runs`가 맡습니다.
// 작업 하나가 던져도 다른 작업은 계속 부르고, 다음 배치 시각에 다시 돕니다.
//
// 작업마다 시각 설정 키가 따로 없어 모두 `report.daily_batch_time`에 돕니다(#153 PR 본문).

export interface DailyTask {
  /** 로그에 남기는 작업 이름(보통 `JOB_NAMES`의 값) */
  name: string;
  /** `runDate`는 오늘 한국 시간 날짜 `YYYY-MM-DD`입니다. */
  run: (input: { now: Date; runDate: string }) => Promise<unknown>;
}

export interface DailyJobSchedulerOptions {
  /** 배치 시각 `HH:mm`(한국 시간). 보통 `report.daily_batch_time` */
  batchTime: string;
  tasks: readonly DailyTask[];
  logger: Logger;
  now?: () => Date;
}

export interface DailyJobScheduler {
  stop(): Promise<void>;
}

export function startDailyJobScheduler(options: DailyJobSchedulerOptions): DailyJobScheduler {
  const now = options.now ?? (() => new Date());
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let running: Promise<void> = Promise.resolve();

  const tick = async (): Promise<void> => {
    const at = now();
    // 타이머가 시각보다 조금 일찍 깨거나, 켜진 때가 배치 시각 전이면 아무것도 하지 않고 다음 시각을 기다립니다.
    if (!isPastDailyBatchTime(at, options.batchTime)) {
      return;
    }
    const runDate = kstDateOf(at);
    for (const task of options.tasks) {
      if (stopped) {
        return;
      }
      try {
        await task.run({ now: at, runDate });
      } catch (error) {
        options.logger.error("정기 작업이 실패함, 다음 배치 시각에 다시 함", { job: task.name, runDate, reason: error instanceof Error ? error.name : "UNKNOWN" });
      }
    }
  };
  const schedule = (): void => {
    if (stopped) {
      return;
    }
    timer = setTimeout(() => {
      running = tick().then(schedule);
    }, msUntilNextDailyBatch(now(), options.batchTime));
    timer.unref();
  };

  running = tick().then(schedule);
  return {
    async stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
      }
      await running;
    },
  };
}

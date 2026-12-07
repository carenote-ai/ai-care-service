// 시간에 기대는 동작(5초 안의 인증, 만료 뒤 60초, ping, 시험의 10초)을 시계 없이 시험하려고 시계와 타이머를 한 곳으로 모았습니다.

export interface Scheduler {
  /** 지금 시각(ms) */
  now(): number;
  /** `ms` 뒤에 한 번 부릅니다. 돌려주는 함수가 취소합니다. */
  after(ms: number, run: () => void): () => void;
  /** `ms`마다 부릅니다. 돌려주는 함수가 멈춥니다. */
  every(ms: number, run: () => void): () => void;
}

export const realScheduler: Scheduler = {
  now: () => Date.now(),
  after(ms, run) {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
  every(ms, run) {
    const timer = setInterval(run, ms);
    return () => clearInterval(timer);
  },
};

export interface FakeScheduler extends Scheduler {
  /** 시계를 `ms`만큼 앞으로 보내면서 그사이 시각이 된 타이머를 순서대로 부릅니다. */
  advance(ms: number): void;
  /** 시험용: 시계만 옮기고 타이머는 부르지 않습니다(이미 지난 시각을 흉내). */
  setNow(ms: number): void;
  pendingCount(): number;
}

export function createFakeScheduler(startMs = Date.parse("2026-12-08T09:00:00+09:00")): FakeScheduler {
  let current = startMs;
  let nextId = 0;
  const timers = new Map<number, { at: number; run: () => void; interval: number | null }>();

  return {
    now: () => current,
    after(ms, run) {
      const id = nextId++;
      timers.set(id, { at: current + ms, run, interval: null });
      return () => void timers.delete(id);
    },
    every(ms, run) {
      const id = nextId++;
      timers.set(id, { at: current + ms, run, interval: ms });
      return () => void timers.delete(id);
    },
    advance(ms) {
      const target = current + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) {
          break;
        }
        const [id, timer] = due;
        current = Math.max(current, timer.at);
        if (timer.interval === null) {
          timers.delete(id);
        } else {
          timer.at += timer.interval;
        }
        timer.run();
      }
      current = target;
    },
    setNow(ms) {
      current = ms;
    },
    pendingCount: () => timers.size,
  };
}

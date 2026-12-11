import { describe, expect, it, vi } from "vitest";
import { startDailyJobScheduler, type DailyTask } from "./scheduler.js";

// 이슈 #153: 하루 한 번 도는 정기 작업 스케줄러. 켜질 때 한 번, 배치 시각 전에는 부르지 않고, 작업 하나가 던져도 다른 작업은 부른다.

const kst = (date: string, time: string) => new Date(`${date}T${time}:00+09:00`);
const silent = (() => {
  const lines: Array<Record<string, unknown>> = [];
  const logger = {
    error: (msg: string, fields?: Record<string, unknown>) => void lines.push({ msg, ...fields }),
    warn: () => undefined,
    info: () => undefined,
    debug: () => undefined,
    child: () => logger,
    lines,
  };
  return logger;
})();

describe("정기 작업 스케줄러 (#153)", () => {
  it("켜질 때 배치 시각이 지났으면 작업을 차례로 부르고 오늘 한국 날짜를 넘긴다", async () => {
    const calls: string[] = [];
    const task = (name: string): DailyTask => ({ name, run: async ({ runDate }) => void calls.push(`${name}:${runDate}`) });
    const scheduler = startDailyJobScheduler({ batchTime: "10:00", logger: silent, now: () => kst("2026-12-10", "23:30"), tasks: [task("A"), task("B")] });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    await scheduler.stop();

    expect(calls).toEqual(["A:2026-12-10", "B:2026-12-10"]);
  });

  it("멈추면 하던 작업은 끝내고 다음 작업은 시작하지 않는다", async () => {
    const calls: string[] = [];
    const scheduler = startDailyJobScheduler({
      batchTime: "10:00",
      logger: silent,
      now: () => kst("2026-12-10", "10:00"),
      tasks: [
        { name: "A", run: async () => void calls.push("A") },
        { name: "B", run: async () => void calls.push("B") },
      ],
    });
    await scheduler.stop();

    expect(calls).toEqual(["A"]);
  });

  it("배치 시각 전에 켜지면 부르지 않는다", async () => {
    const calls: string[] = [];
    const scheduler = startDailyJobScheduler({
      batchTime: "10:00",
      logger: silent,
      now: () => kst("2026-12-10", "09:59"),
      tasks: [{ name: "A", run: async () => void calls.push("A") }],
    });
    await scheduler.stop();

    expect(calls).toEqual([]);
  });

  it("작업 하나가 던져도 다음 작업은 부르고, 실패는 오류 종류만 로그에 남긴다", async () => {
    const calls: string[] = [];
    const scheduler = startDailyJobScheduler({
      batchTime: "10:00",
      logger: silent,
      now: () => kst("2026-12-10", "10:00"),
      tasks: [
        {
          name: "BROKEN",
          run: async () => {
            throw new TypeError("홍길동");
          },
        },
        { name: "NEXT", run: async () => void calls.push("NEXT") },
      ],
    });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    await scheduler.stop();

    expect(calls).toEqual(["NEXT"]);
    expect(silent.lines.at(-1)).toMatchObject({ job: "BROKEN", runDate: "2026-12-10", reason: "TypeError" });
    expect(JSON.stringify(silent.lines)).not.toContain("홍길동");
  });
});

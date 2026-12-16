import { describe, expect, it } from "vitest";
import { summarizeActivity, type DailyActivityBatch } from "./daily-content.js";

// 활동 요약 집계(#380, 명세 03 F-DET-06 3번). DB 없이 도는 순수 함수 시험입니다.

const DATE = "2026-12-09";
const bucket = (standingSec: number, sittingSec: number, lyingSec: number, absentSec: number) => ({ standingSec, sittingSec, lyingSec, absentSec, activityIndex: 0 });
const batch = (deviceId: string, cameraLabel: string, hourStart: string, buckets: unknown): DailyActivityBatch => ({ deviceId, cameraLabel, hourStart: new Date(hourStart), buckets });

describe("summarizeActivity", () => {
  it("시간대별 활동량은 고른 카메라의 1분 값 평균이다(#120)", () => {
    const at = new Date(`${DATE}T09:00:00+09:00`);
    const buckets = Array.from({ length: 60 }, (_, i) => ({ standingSec: 60, sittingSec: 0, lyingSec: 0, absentSec: 0, activityIndex: i < 30 ? 0.2 : 0.6 }));
    const result = summarizeActivity(DATE, [{ deviceId: "d1", cameraLabel: "안방", hourStart: at, buckets }]);
    expect([...result.hourlyActivity.keys()]).toEqual([9]);
    expect(result.hourlyActivity.get(9)).toBeCloseTo(0.4);
  });

  it("묶음이 없으면 0분·빈 목록이다", () => {
    expect(summarizeActivity(DATE, [])).toEqual({ postureMinutes: { standing: 0, sitting: 0, lying: 0, absent: 0 }, where: [], activeMinutes: new Map(), hourlyActivity: new Map() });
  });

  it("한국 시간 그날 안의 1분만 센다(전날 23:30에 시작한 묶음은 뒤 30분만)", () => {
    const result = summarizeActivity(DATE, [batch("a", "안방", "2026-12-08T23:30:00+09:00", Array.from({ length: 60 }, () => bucket(60, 0, 0, 0)))]);
    expect(result.postureMinutes).toEqual({ standing: 30, sitting: 0, lying: 0, absent: 0 });
    expect(result.where).toEqual(["안방"]);
  });

  it("사람이 보인 시간이 같으면 기기 번호가 앞인 카메라 1대만 센다", () => {
    const at = `${DATE}T12:00:00+09:00`;
    const result = summarizeActivity(DATE, [
      batch("b", "거실", at, Array.from({ length: 60 }, () => bucket(0, 60, 0, 0))),
      batch("a", "안방", at, Array.from({ length: 60 }, () => bucket(60, 0, 0, 0))),
    ]);
    expect(result.postureMinutes).toEqual({ standing: 60, sitting: 0, lying: 0, absent: 0 });
    expect(result.where).toEqual(["안방"]);
  });

  it("어느 카메라에도 사람이 보이지 않은 1분은 화면에 없음만 늘고 위치에 넣지 않는다", () => {
    const at = `${DATE}T12:00:00+09:00`;
    const result = summarizeActivity(DATE, [
      batch("a", "안방", at, Array.from({ length: 60 }, () => bucket(0, 0, 0, 60))),
      batch("b", "거실", at, Array.from({ length: 60 }, () => bucket(0, 0, 0, 60))),
    ]);
    expect(result).toEqual({ postureMinutes: { standing: 0, sitting: 0, lying: 0, absent: 60 }, where: [], activeMinutes: new Map(), hourlyActivity: expect.any(Map) });
  });

  it("1분 칸이 60초를 넘으면 60초로 잘라 센다(서 있음 → 앉음 → 누움 → 화면에 없음 순서)", () => {
    const result = summarizeActivity(DATE, [batch("a", "안방", `${DATE}T12:00:00+09:00`, Array.from({ length: 60 }, () => bucket(100000, 30, 30, 30)))]);
    expect(result.postureMinutes).toEqual({ standing: 60, sitting: 0, lying: 0, absent: 0 });
    const split = summarizeActivity(DATE, [batch("a", "안방", `${DATE}T12:00:00+09:00`, Array.from({ length: 60 }, () => bucket(0, 40, 40, 40)))]);
    expect(split.postureMinutes).toEqual({ standing: 0, sitting: 40, lying: 20, absent: 0 });
  });

  it("형식이 맞지 않는 묶음은 집계에서 뺀다", () => {
    const result = summarizeActivity(DATE, [batch("a", "안방", `${DATE}T12:00:00+09:00`, [{ standingSec: "많이" }])]);
    expect(result).toEqual({ postureMinutes: { standing: 0, sitting: 0, lying: 0, absent: 0 }, where: [], activeMinutes: new Map(), hourlyActivity: new Map() });
  });
});

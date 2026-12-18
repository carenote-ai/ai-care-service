import { describe, expect, it } from "vitest";
import { buildDailyReportContent, summarizeActivity, type DailyActivityBatch, type DailyVisitLog } from "./daily-content.js";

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

describe("LOW_UPTIME 문장 (#766)", () => {
  const log: DailyVisitLog = { id: "log-1", startTime: "09:00", endTime: "10:00", serviceType: null, mealCount: null, memo: null, health: "NORMAL", mealStatus: null, medication: null, emotion: null, specialNote: null, callResult: null, voiceAbnormality: null };
  const cameras = [
    { deviceId: "d1", label: "안방", uptimeRatio: 0.5, detectableMinutes: 0 },
    { deviceId: "d2", label: "거실", uptimeRatio: 0.2, detectableMinutes: 0 },
  ];

  it("카메라마다 다른 사실이라 AI 문장이 있어도 코드 문장을 그대로 쓴다 (카메라 이름·비율이 사라지지 않음)", () => {
    const ai = {
      summaryLine: "안정적으로 지냈습니다.",
      visitLogSummaries: [],
      anomalyTexts: [{ code: "LOW_UPTIME" as const, text: "카메라 가동률이 낮았습니다.", basis: [log.id] }],
      recommendations: [],
    };
    const { content } = buildDailyReportContent({ date: "2026-12-10", recipientName: "대상자", visitLogs: [log], incidents: [], cameras, lowUptimePct: 80 }, ai);
    const lines = content.anomalies.filter((entry) => entry.code === "LOW_UPTIME").map((entry) => entry.text);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("안방");
    expect(lines[0]).toContain("50%");
    expect(lines[1]).toContain("거실");
    expect(lines[1]).toContain("20%");
  });
});

describe("일일 리포트 본문의 활동 요약 postureMinutes (#389, 부록 B 358번)", () => {
  const base = { date: DATE, recipientName: "대상자", visitLogs: [], incidents: [] };

  it("그날 묶음이 하나도 없으면 null이다(활동 요약 묶음 목록이 없거나 비어 있을 때)", () => {
    expect(buildDailyReportContent(base, null).content.activity.postureMinutes).toBeNull();
    expect(buildDailyReportContent({ ...base, activityBatches: [] }, null).content.activity.postureMinutes).toBeNull();
  });

  it("묶음이 있고 사람이 안 보인 0분인 날은 null이 아니라 숫자 0이다", () => {
    const zero = batch("d1", "안방", "2026-12-09T00:00:00+09:00", [bucket(0, 0, 0, 0)]);
    expect(buildDailyReportContent({ ...base, activityBatches: [zero] }, null).content.activity.postureMinutes).toEqual({ standing: 0, sitting: 0, lying: 0, absent: 0 });
  });

  it("묶음이 있으면 집계한 분이 숫자로 들어간다", () => {
    const some = batch("d1", "안방", "2026-12-09T00:00:00+09:00", [bucket(60, 0, 0, 0)]);
    expect(buildDailyReportContent({ ...base, activityBatches: [some] }, null).content.activity.postureMinutes).toEqual({ standing: 1, sitting: 0, lying: 0, absent: 0 });
  });
});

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

describe("평소 대비 비교 (#189, 명세 04 F-RPT-11)", () => {
  const base = { date: DATE, recipientName: "대상자", visitLogs: [], incidents: [] };
  const config = { days: 7, ratio: 2 };
  /** 그날 09시 한 시간 묶음: 누움 `lyingMin`분, 나머지는 서 있음. */
  const hour = (day: string, lyingMin: number) =>
    batch("d1", "안방", `${day}T09:00:00+09:00`, Array.from({ length: 60 }, (_, i) => (i < lyingMin ? bucket(0, 0, 60, 0) : bucket(60, 0, 0, 0))));
  /** 2026-12-02 ~ 12-08(그날 전날부터 7일)마다 누움 `lyingMin`분. `skip`의 날짜는 묶음이 없습니다. */
  const past = (lyingMin: number, skip: string[] = []) =>
    ["2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2026-12-08"].filter((day) => !skip.includes(day)).map((day) => hour(day, lyingMin));

  it("7일 자료가 있으면 평균과 누움 배수가 보고서에 들어간다", () => {
    const { content } = buildDailyReportContent({ ...base, activityBatches: [hour(DATE, 15)], baselineConfig: config, pastActivityBatches: past(10) }, null);
    expect(content.activity.baseline).toEqual({ days: 7, postureMinutesAvg: { standing: 50, sitting: 0, lying: 10, absent: 0 }, lyingRatio: 1.5 });
    expect(content.anomalies.map((entry) => entry.code)).not.toContain("LYING_DOUBLED");
  });

  it("누움이 평균의 2배 이상이면 LYING_DOUBLED가 붙고, AI 문장이 있어도 코드 문장(평균 일수·배수)을 쓴다", () => {
    const ai = { summaryLine: "요약", visitLogSummaries: [], anomalyTexts: [{ code: "LYING_DOUBLED" as const, text: "많이 누워 있었습니다.", basis: ["x"] }], recommendations: [] };
    const { content, anomalies } = buildDailyReportContent({ ...base, activityBatches: [hour(DATE, 20)], baselineConfig: config, pastActivityBatches: past(10) }, ai);
    expect(content.activity.baseline?.lyingRatio).toBe(2);
    const line = content.anomalies.find((entry) => entry.code === "LYING_DOUBLED");
    expect(line).toEqual({ code: "LYING_DOUBLED", at: null, refType: null, refId: null, text: "누워 있던 시간이 최근 7일 평균의 2배로 기준 2배 이상입니다." });
    expect(anomalies.filter((entry) => entry.code === "LYING_DOUBLED")).toHaveLength(1);
  });

  it("2배에 못 미치면(1.9배) LYING_DOUBLED가 없다", () => {
    const { content } = buildDailyReportContent({ ...base, activityBatches: [hour(DATE, 19)], baselineConfig: config, pastActivityBatches: past(10) }, null);
    expect(content.activity.baseline?.lyingRatio).toBe(1.9);
    expect(content.anomalies.map((entry) => entry.code)).not.toContain("LYING_DOUBLED");
  });

  it("1.96배는 lyingRatio가 2가 아니라 1.9이고 LYING_DOUBLED가 없다(화면 배수와 판정이 어긋나지 않음)", () => {
    // 평균 25분, 그날 49분 = 1.96배
    const { content } = buildDailyReportContent({ ...base, activityBatches: [hour(DATE, 49)], baselineConfig: config, pastActivityBatches: past(25) }, null);
    expect(content.activity.baseline?.lyingRatio).toBe(1.9);
    expect(content.anomalies.map((entry) => entry.code)).not.toContain("LYING_DOUBLED");
  });

  it("묶음이 있는 날이 7일보다 적으면 baseline은 null(비교 자료 부족)이고 LYING_DOUBLED도 없다", () => {
    const { content } = buildDailyReportContent({ ...base, activityBatches: [hour(DATE, 60)], baselineConfig: config, pastActivityBatches: past(10, ["2026-12-05"]) }, null);
    expect(content.activity.baseline).toBeNull();
    expect(content.anomalies.map((entry) => entry.code)).not.toContain("LYING_DOUBLED");
  });

  it("비교 기간 밖(8일 전·그날)의 묶음은 평균에 넣지 않는다", () => {
    const outside = [hour("2026-12-01", 60), hour(DATE, 60)];
    const { content } = buildDailyReportContent({ ...base, activityBatches: [hour(DATE, 10)], baselineConfig: config, pastActivityBatches: [...past(10, ["2026-12-02"]), ...outside] }, null);
    expect(content.activity.baseline).toBeNull();
  });

  it("평균 누움이 0분이면 배수를 잴 수 없어 lyingRatio 0, LYING_DOUBLED 없음", () => {
    const { content } = buildDailyReportContent({ ...base, activityBatches: [hour(DATE, 30)], baselineConfig: config, pastActivityBatches: past(0) }, null);
    expect(content.activity.baseline?.lyingRatio).toBe(0);
    expect(content.anomalies.map((entry) => entry.code)).not.toContain("LYING_DOUBLED");
  });

  it("그날 활동 요약이 없거나 설정을 넘기지 않으면 비교하지 않는다", () => {
    expect(buildDailyReportContent({ ...base, baselineConfig: config, pastActivityBatches: past(10) }, null).content.activity.baseline).toBeNull();
    expect(buildDailyReportContent({ ...base, activityBatches: [hour(DATE, 30)], pastActivityBatches: past(10) }, null).content.activity.baseline).toBeNull();
  });
});

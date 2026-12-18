import { describe, expect, it } from "vitest";
import { detectAnomalies } from "./anomalies.js";

// 이슈 #766: 카메라 가동률이 기준 미만이면 카메라마다 LOW_UPTIME. 기준값은 설정 키(`report.low_uptime_pct`)에서만 받습니다.

const base = { date: "2026-12-10", visitLogs: [], incidents: [], aiFailed: false };

describe("LOW_UPTIME 판정 (#766)", () => {
  it("기준 미만인 카메라마다 붙고, 기준과 같거나 높으면 붙지 않는다", () => {
    const found = detectAnomalies({
      ...base,
      lowUptimePct: 80,
      cameras: [
        { label: "안방", uptimeRatio: 0.79 },
        { label: "거실", uptimeRatio: 0.8 },
        { label: "부엌", uptimeRatio: 0.1 },
      ],
    });
    expect(found.map((item) => item.code)).toEqual(["LOW_UPTIME", "LOW_UPTIME"]);
    expect(found[0]!.text).toContain("안방");
    expect(found[1]!.text).toContain("부엌");
  });

  it("문장의 가동률은 소수 한 자리까지 보이고 반올림으로 기준 80%와 모순되지 않는다", () => {
    for (const [ratio, text] of [[0.796, "79.6%"], [0.7999, "79.9%"], [0.5, "50%"]] as const) {
      const [found] = detectAnomalies({ ...base, lowUptimePct: 80, cameras: [{ label: "안방", uptimeRatio: ratio }] });
      expect(found!.text).toContain(`가동률이 ${text}로 기준 80% 미만`);
    }
  });

  it("분모가 0이라 가동률을 알 수 없는 카메라는 판정하지 않는다", () => {
    expect(detectAnomalies({ ...base, lowUptimePct: 80, cameras: [{ label: "안방", uptimeRatio: null }] })).toEqual([]);
  });

  it("기준값을 받지 않으면 판정하지 않는다 (코드에 기본값이 없음)", () => {
    expect(detectAnomalies({ ...base, cameras: [{ label: "안방", uptimeRatio: 0 }] })).toEqual([]);
  });
});

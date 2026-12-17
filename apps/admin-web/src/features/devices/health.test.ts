// 기기 상태 칸의 글(이슈 #121). 서버가 준 값에 단위와 이름만 붙이는지 확인합니다.
import { DeviceWarningKind } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { batteryText, fpsText, NO_VALUE, temperatureText, warningLabels } from "./health";

describe("기기 상태 칸의 글", () => {
  it("배터리는 잔량과 충전 여부를 함께, 모르는 값은 빼고 보여 준다", () => {
    expect(batteryText({ lastBatteryPct: 15, lastIsCharging: false })).toBe("15% · 충전 안 함");
    expect(batteryText({ lastBatteryPct: 99.6, lastIsCharging: true })).toBe("100% · 충전 중");
    expect(batteryText({ lastBatteryPct: 40, lastIsCharging: null })).toBe("40%");
    expect(batteryText({ lastBatteryPct: null, lastIsCharging: true })).toBe(NO_VALUE);
  });

  it("온도와 fps는 소수 첫째 자리까지, 값이 없으면 '없음'", () => {
    expect(temperatureText(45)).toBe("45℃");
    expect(temperatureText(38.04)).toBe("38℃");
    expect(temperatureText(null)).toBe(NO_VALUE);
    expect(fpsText(9.96)).toBe("10");
    expect(fpsText(null)).toBe(NO_VALUE);
  });

  it("모든 경고 종류에 이름이 있다", () => {
    const labels = warningLabels(DeviceWarningKind.options);
    expect(labels).toHaveLength(DeviceWarningKind.options.length);
    for (const label of labels) expect(label.length).toBeGreaterThan(0);
  });
});

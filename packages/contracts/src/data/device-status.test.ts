import { describe, expect, it } from "vitest";
import { DeviceStatusView, DeviceWarningKind } from "./device-status.js";

describe("기기 상태 조회 응답 (#99)", () => {
  const online = {
    connection: "ONLINE",
    offlineReason: null,
    offlineSince: null,
    lastHeartbeatAt: "2026-12-08T14:32:43+09:00",
    lastBatteryPct: 80,
    lastIsCharging: true,
    lastTemperatureC: null,
    lastActualFps: 15,
    lastMotionAt: null,
    appVersion: "1.0.0",
    warnings: [],
  };

  it("첫 heartbeat 전의 기기도 같은 모양이다 (빈 값은 null)", () => {
    const first = { ...online, connection: "OFFLINE", offlineReason: "NO_HEARTBEAT", lastHeartbeatAt: null, lastBatteryPct: null, lastIsCharging: null, lastActualFps: null };
    expect(DeviceStatusView.safeParse(first).success).toBe(true);
  });

  it("모르는 연결 상태·경고·끊김 이유는 받지 않는다", () => {
    expect(DeviceStatusView.safeParse({ ...online, connection: "AUTH_FAILED" }).success).toBe(false);
    expect(DeviceStatusView.safeParse({ ...online, offlineReason: "UNKNOWN" }).success).toBe(false);
    expect(DeviceStatusView.safeParse({ ...online, warnings: ["NOPE"] }).success).toBe(false);
  });

  it("경고는 명세 02 F-DEV-04가 말한 것을 모두 담는다", () => {
    expect(DeviceWarningKind.options).toEqual([
      "LOW_BATTERY",
      "HIGH_TEMPERATURE",
      "TOO_DARK",
      "CLOCK_SKEW",
      "OFFLINE_ESCALATED",
      "FALL_EVENT_REJECTED",
      "CONFIG_STALE",
      "APP_VERSION_BELOW_MIN",
    ]);
  });
});

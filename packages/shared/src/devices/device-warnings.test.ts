import { describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { DEVICE_STATE_KEYS, evaluateDeviceStatus, isBelowMinAppVersion, type DeviceStatusConfig, type DeviceStatusFacts } from "./device-warnings.js";

// 이슈 #99 할 일 5(경고 판정)와 끊김 표시. 숫자는 설정 파일의 값을 읽어 기대값을 계산합니다(코드에 숫자를 두지 않음).

const device = loadConfig().device;
const config: DeviceStatusConfig = device;
const now = new Date("2026-12-08T03:00:00Z");
const secondsAgo = (sec: number) => new Date(now.getTime() - sec * 1000);
const minutesAgo = (min: number) => secondsAgo(min * 60);

function facts(patch: Partial<DeviceStatusFacts> = {}): DeviceStatusFacts {
  return {
    status: "ACTIVE",
    appVersion: "1.0.0",
    lastHeartbeatAt: secondsAgo(10),
    lastBatteryPct: 80,
    lastIsCharging: false,
    lastTemperatureC: 30,
    lastActualFps: 15,
    lastMotionAt: null,
    clockSkewSec: 0,
    offlineSince: null,
    authFailedAt: null,
    warnings: {},
    ...patch,
  };
}

describe("끊김 판정", () => {
  it("방금 heartbeat가 온 기기는 온라인이고 경고가 없다", () => {
    const view = evaluateDeviceStatus(facts(), config, now);
    expect(view).toMatchObject({ connection: "ONLINE", offlineReason: null, offlineSince: null, warnings: [] });
  });

  it("끊김 기준 시간 직전까지는 온라인, 기준 시간이 되면 끊김이다", () => {
    const justBefore = evaluateDeviceStatus(facts({ lastHeartbeatAt: secondsAgo(device.offline_threshold_sec - 1) }), config, now);
    expect(justBefore.connection).toBe("ONLINE");
    const atThreshold = evaluateDeviceStatus(facts({ lastHeartbeatAt: secondsAgo(device.offline_threshold_sec) }), config, now);
    expect(atThreshold).toMatchObject({ connection: "OFFLINE", offlineReason: "NO_HEARTBEAT" });
  });

  it("첫 heartbeat 전의 기기는 끊김이다", () => {
    const view = evaluateDeviceStatus(facts({ lastHeartbeatAt: null, lastBatteryPct: null, lastIsCharging: null }), config, now);
    expect(view).toMatchObject({ connection: "OFFLINE", offlineReason: "NO_HEARTBEAT", offlineSince: null, lastHeartbeatAt: null });
  });

  it("끊김 표시에 마지막 신호 때의 배터리·충전 여부가 남는다", () => {
    const view = evaluateDeviceStatus(facts({ lastHeartbeatAt: minutesAgo(10), lastBatteryPct: 42, lastIsCharging: true }), config, now);
    expect(view).toMatchObject({ connection: "OFFLINE", lastBatteryPct: 42, lastIsCharging: true });
  });

  it("끊김 시작 시각은 기록된 값, 없으면 마지막 신호 시각이다", () => {
    const last = minutesAgo(10);
    const recorded = minutesAgo(9);
    expect(evaluateDeviceStatus(facts({ lastHeartbeatAt: last, offlineSince: recorded }), config, now).offlineSince).toBe(recorded.toISOString());
    expect(evaluateDeviceStatus(facts({ lastHeartbeatAt: last }), config, now).offlineSince).toBe(last.toISOString());
  });

  it("heartbeat가 오고 있어도 카메라 실패가 실려 오면 끊김과 같다", () => {
    const view = evaluateDeviceStatus(facts({ warnings: { [DEVICE_STATE_KEYS.CAMERA_FAILED_SINCE]: minutesAgo(1).toISOString() } }), config, now);
    expect(view).toMatchObject({ connection: "OFFLINE", offlineReason: "CAMERA_FAILED" });
  });

  it("인증 실패로 heartbeat가 거부되는 동안은 끊김이고 이유가 인증 실패다", () => {
    const view = evaluateDeviceStatus(facts({ lastHeartbeatAt: minutesAgo(10), authFailedAt: minutesAgo(8) }), config, now);
    expect(view).toMatchObject({ connection: "OFFLINE", offlineReason: "AUTH_FAILED" });
  });

  it("인증 실패 표시가 남아 있어도 heartbeat가 오고 있으면 온라인이다", () => {
    const view = evaluateDeviceStatus(facts({ authFailedAt: minutesAgo(8) }), config, now);
    expect(view).toMatchObject({ connection: "ONLINE", offlineReason: null });
  });

  it("끊김이 에스컬레이션 시간을 넘으면 경고 OFFLINE_ESCALATED가 붙는다", () => {
    const before = evaluateDeviceStatus(facts({ lastHeartbeatAt: minutesAgo(device.offline_escalate_min - 1), offlineSince: minutesAgo(device.offline_escalate_min - 1) }), config, now);
    expect(before.warnings).not.toContain("OFFLINE_ESCALATED");
    const after = evaluateDeviceStatus(facts({ lastHeartbeatAt: minutesAgo(device.offline_escalate_min), offlineSince: minutesAgo(device.offline_escalate_min) }), config, now);
    expect(after.warnings).toContain("OFFLINE_ESCALATED");
  });
});

describe("경고 판정", () => {
  it("배터리가 기준 미만이면서 충전 중이 아니면 배터리 경고다", () => {
    const low = device.low_battery_pct - 5;
    expect(evaluateDeviceStatus(facts({ lastBatteryPct: low, lastIsCharging: false }), config, now).warnings).toEqual(["LOW_BATTERY"]);
  });

  it("충전 중이면 배터리가 낮아도 경고가 없다", () => {
    expect(evaluateDeviceStatus(facts({ lastBatteryPct: 5, lastIsCharging: true }), config, now).warnings).toEqual([]);
  });

  it("배터리가 기준과 같으면 경고가 없다 (미만만)", () => {
    expect(evaluateDeviceStatus(facts({ lastBatteryPct: device.low_battery_pct, lastIsCharging: false }), config, now).warnings).toEqual([]);
  });

  it("온도가 기준 이상이면 온도 경고, 바로 아래면 없다", () => {
    expect(evaluateDeviceStatus(facts({ lastTemperatureC: device.high_temp_c }), config, now).warnings).toEqual(["HIGH_TEMPERATURE"]);
    expect(evaluateDeviceStatus(facts({ lastTemperatureC: device.high_temp_c - 0.1 }), config, now).warnings).toEqual([]);
    expect(evaluateDeviceStatus(facts({ lastTemperatureC: null }), config, now).warnings).toEqual([]);
  });

  it("어두움이 기준 시간을 넘어 이어지면 감지 불가(어두움) 경고, 그 전에는 없다", () => {
    const key = DEVICE_STATE_KEYS.TOO_DARK_SINCE;
    expect(evaluateDeviceStatus(facts({ warnings: { [key]: minutesAgo(device.dark_warn_min - 1).toISOString() } }), config, now).warnings).toEqual([]);
    expect(evaluateDeviceStatus(facts({ warnings: { [key]: minutesAgo(device.dark_warn_min).toISOString() } }), config, now).warnings).toEqual([]);
    expect(evaluateDeviceStatus(facts({ warnings: { [key]: secondsAgo(device.dark_warn_min * 60 + 1).toISOString() } }), config, now).warnings).toEqual(["TOO_DARK"]);
  });

  it("기기 시각 차이가 허용 범위를 넘으면 시계 틀림 경고다 (앞서도 뒤서도)", () => {
    const max = device.clock_skew_max_sec;
    expect(evaluateDeviceStatus(facts({ clockSkewSec: max }), config, now).warnings).toEqual([]);
    expect(evaluateDeviceStatus(facts({ clockSkewSec: max + 1 }), config, now).warnings).toEqual(["CLOCK_SKEW"]);
    expect(evaluateDeviceStatus(facts({ clockSkewSec: -(max + 1) }), config, now).warnings).toEqual(["CLOCK_SKEW"]);
  });

  it("낙상 기록 거부와 설정 오래됨은 감지 이벤트 처리가 남긴 표시를 그대로 경고로 보여 준다", () => {
    const at = minutesAgo(3).toISOString();
    const view = evaluateDeviceStatus(facts({ warnings: { [DEVICE_STATE_KEYS.FALL_EVENT_REJECTED]: at, [DEVICE_STATE_KEYS.CONFIG_STALE]: at } }), config, now);
    expect(view.warnings).toEqual(["FALL_EVENT_REJECTED", "CONFIG_STALE"]);
  });

  it("모양이 다른 경고 값은 버린다", () => {
    const view = evaluateDeviceStatus(facts({ warnings: { [DEVICE_STATE_KEYS.CONFIG_STALE]: 7 } }), config, now);
    expect(view.warnings).toEqual([]);
    expect(evaluateDeviceStatus(facts({ warnings: null }), config, now).warnings).toEqual([]);
    expect(evaluateDeviceStatus(facts({ warnings: ["x"] }), config, now).warnings).toEqual([]);
  });

  it("최소 지원 버전이 비어 있으면 검사하지 않고, 있으면 낮은 버전만 경고다", () => {
    expect(evaluateDeviceStatus(facts({ appVersion: "0.0.1" }), config, now).warnings).toEqual([]);
    const withMin: DeviceStatusConfig = { ...config, min_supported_app_version: "1.10.0" };
    expect(evaluateDeviceStatus(facts({ appVersion: "1.9.0" }), withMin, now).warnings).toEqual(["APP_VERSION_BELOW_MIN"]);
    expect(evaluateDeviceStatus(facts({ appVersion: "1.10.0" }), withMin, now).warnings).toEqual([]);
    expect(evaluateDeviceStatus(facts({ appVersion: "2.0.0" }), withMin, now).warnings).toEqual([]);
  });
});

describe("isBelowMinAppVersion", () => {
  it("숫자로 견준다 (1.10.0이 1.9.0보다 높다)", () => {
    expect(isBelowMinAppVersion("1.9.0", "1.10.0")).toBe(true);
    expect(isBelowMinAppVersion("1.10.0", "1.9.0")).toBe(false);
  });
  it("형식이 아닌 버전이나 비어 있는 설정은 견주지 않는다", () => {
    expect(isBelowMinAppVersion("abc", "1.0.0")).toBe(false);
    expect(isBelowMinAppVersion("1.0.0", null)).toBe(false);
  });
});

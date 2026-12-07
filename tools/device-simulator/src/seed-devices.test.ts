import { describe, expect, it } from "vitest";
import { SIMULATOR_DEVICE_ID, SIMULATOR_TOKEN_ID } from "./defaults.js";
import { conflictingOptions, SEED_DEVICES } from "./seed-devices.js";

// `simulate heartbeat --all-seed-devices`가 쓰는 시드 기기 목록 (이슈 #297).
// 값이 시드와 같은지는 서버 쪽 `backend/api/src/seed/simulator-compat.test.ts`가 확인합니다.

describe("시드 기기 목록", () => {
  it("안방·거실·시뮬레이터 3대이고 기기 ID와 토큰 ID가 서로 다르다", () => {
    expect(SEED_DEVICES.map((device) => device.label)).toEqual(["안방", "거실", "시뮬레이터"]);
    expect(new Set(SEED_DEVICES.map((device) => device.deviceId)).size).toBe(3);
    expect(new Set(SEED_DEVICES.map((device) => device.tokenId)).size).toBe(3);
  });

  it("시뮬레이터 기기는 기본 시뮬레이터 기기와 같다", () => {
    expect(SEED_DEVICES.find((device) => device.label === "시뮬레이터")).toMatchObject({ deviceId: SIMULATOR_DEVICE_ID, tokenId: SIMULATOR_TOKEN_ID });
  });
});

describe("--all-seed-devices와 같이 줄 수 없는 옵션", () => {
  it("기기를 하나로 정하는 옵션(--token·--device-id·--token-id)을 돌려준다", () => {
    expect(conflictingOptions({})).toEqual([]);
    expect(conflictingOptions({ token: "x" })).toEqual(["--token"]);
    expect(conflictingOptions({ "device-id": "a", "token-id": "b" })).toEqual(["--device-id", "--token-id"]);
    expect(conflictingOptions({ token: "x", "device-id": "a", "token-id": "b" })).toEqual(["--token", "--device-id", "--token-id"]);
  });
});

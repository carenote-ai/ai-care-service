import { fileURLToPath } from "node:url";
import { FallDetectedEvent } from "@ai-care/contracts";
import { loadConfig } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import { createDeviceTokenVerifier } from "../devices/device-token.js";
import { classifyLateness, currentFallConfigResolver, verifyFallEvent } from "../devices/fall-verification.js";
import { verifyRecipientDeviceToken } from "../recipient-devices/recipient-device-token.js";
import { SEED_DEVICE_TOKEN_IDS, SEED_IDS, SEED_RECIPIENT_PHONE_TOKEN_IDS } from "./ids.js";

// 이벤트 시뮬레이터(`tools/device-simulator`, #92)가 서버와 맞는지 서버 쪽 코드로 확인합니다. DB는 쓰지 않습니다.
// api는 시뮬레이터 패키지에 의존하지 않으므로(도구가 서버를 부르는 방향뿐) 파일 경로로 불러옵니다. 시뮬레이터가 바뀌어 어긋나면 여기서 실패합니다.

interface SimulatorModules {
  defaults: { SIMULATOR_DEVICE_ID: string; SIMULATOR_TOKEN_ID: string; SIMULATOR_PHONE_ID: string; SIMULATOR_PHONE_TOKEN_ID: string };
  seedDevices: { SEED_DEVICES: ReadonlyArray<{ label: string; deviceId: string; tokenId: string }> };
  token: {
    signDeviceToken(claims: { deviceId: string; tokenId: string }, secret: string): string;
    signRecipientPhoneToken(claims: { recipientDeviceId: string; tokenId: string }, secret: string): string;
  };
  events: {
    buildFallEvent(context: { now: Date }): unknown;
    buildHeartbeatEvent(context: { now: Date; isWsConnected: boolean; status: "low-battery" | "high-temp" }): { payload: { batteryPct: number; isCharging: boolean; temperatureC: number } };
    LYING_STILL_SEC: Record<string, number>;
  };
}

const simulatorFile = (name: string) => fileURLToPath(new URL(`../../../../tools/device-simulator/src/${name}.ts`, import.meta.url));
const load = async (): Promise<SimulatorModules> => ({
  defaults: (await import(/* @vite-ignore */ simulatorFile("defaults"))) as SimulatorModules["defaults"],
  token: (await import(/* @vite-ignore */ simulatorFile("token"))) as SimulatorModules["token"],
  seedDevices: (await import(/* @vite-ignore */ simulatorFile("seed-devices"))) as SimulatorModules["seedDevices"],
  events: (await import(/* @vite-ignore */ simulatorFile("events"))) as SimulatorModules["events"],
});

const SECRET = "test-only-secret-for-simulator-compat";

describe("이벤트 시뮬레이터와 서버가 맞는다 (#92)", () => {
  it("시뮬레이터의 기본 기기 ID와 토큰 식별자가 시드의 시뮬레이터 기기와 같다", async () => {
    const { defaults } = await load();
    expect(defaults.SIMULATOR_DEVICE_ID).toBe(SEED_IDS.devices.simulator);
    expect(defaults.SIMULATOR_TOKEN_ID).toBe(SEED_DEVICE_TOKEN_IDS.simulator);
  });

  it("`--all-seed-devices`가 쓰는 시드 기기 3대의 기기 ID와 토큰 식별자가 시드와 같다 (#297)", async () => {
    const { seedDevices } = await load();
    expect(seedDevices.SEED_DEVICES).toEqual([
      { label: "안방", deviceId: SEED_IDS.devices.bedroom, tokenId: SEED_DEVICE_TOKEN_IDS.bedroom },
      { label: "거실", deviceId: SEED_IDS.devices.livingRoom, tokenId: SEED_DEVICE_TOKEN_IDS.livingRoom },
      { label: "시뮬레이터", deviceId: SEED_IDS.devices.simulator, tokenId: SEED_DEVICE_TOKEN_IDS.simulator },
    ]);
  });

  it("시뮬레이터가 만든 기기 토큰을 서버의 기기 토큰 확인이 풀어 기기 ID와 토큰 식별자를 돌려준다", async () => {
    const { token } = await load();
    const claims = { deviceId: SEED_IDS.devices.simulator, tokenId: SEED_DEVICE_TOKEN_IDS.simulator };
    const verify = createDeviceTokenVerifier(SECRET);
    expect(verify(token.signDeviceToken(claims, SECRET))).toEqual(claims);
    // 다른 키로 만든 토큰은 거부합니다.
    expect(verify(token.signDeviceToken(claims, `${SECRET}-other`))).toBeNull();
  });

  it("도움 요청 각본이 쓰는 대상자 폰 ID·토큰 식별자가 시드와 같고, 그 토큰을 서버의 대상자 폰 토큰 확인이 푼다 (#170)", async () => {
    const { defaults, token } = await load();
    expect(defaults.SIMULATOR_PHONE_ID).toBe(SEED_IDS.recipientPhones.simulator);
    expect(defaults.SIMULATOR_PHONE_TOKEN_ID).toBe(SEED_RECIPIENT_PHONE_TOKEN_IDS.simulator);
    const claims = { recipientDeviceId: SEED_IDS.recipientPhones.simulator, tokenId: SEED_RECIPIENT_PHONE_TOKEN_IDS.simulator };
    expect(verifyRecipientDeviceToken(token.signRecipientPhoneToken(claims, SECRET), SECRET)).toEqual(claims);
    expect(verifyRecipientDeviceToken(token.signRecipientPhoneToken(claims, `${SECRET}-other`), SECRET)).toBeNull();
    // 감지 기기 토큰은 대상자 폰 토큰으로 통하지 않습니다.
    expect(verifyRecipientDeviceToken(token.signDeviceToken({ deviceId: claims.recipientDeviceId, tokenId: claims.tokenId }, SECRET), SECRET)).toBeNull();
  });

  it("배터리·온도 경고 heartbeat는 서버 경고 기준을 넘고, 누움 시간은 운영 누움 기준과 같다 (#92)", async () => {
    const { events } = await load();
    const config = loadConfig({ profile: "operation" });
    const beat = (status: "low-battery" | "high-temp") => events.buildHeartbeatEvent({ now: new Date(), isWsConnected: false, status }).payload;

    expect(beat("low-battery").batteryPct).toBeLessThan(config.device.low_battery_pct);
    expect(beat("low-battery").isCharging).toBe(false);
    expect(beat("high-temp").temperatureC).toBeGreaterThanOrEqual(config.device.high_temp_c);
    expect(events.LYING_STILL_SEC).toEqual({
      FLOOR: config.lying.floor_still_min * 60,
      NON_BEDROOM: config.lying.non_bedroom_still_min * 60,
      DAYTIME: config.lying.daytime_still_min * 60,
      SLEEP_BEDROOM: config.lying.sleep_still_min * 60,
      AFTER_RECOVERY: config.lying.after_recovery_still_min * 60,
    });
  });

  it.each(["operation", "demo"] as const)("낙상 이벤트가 서버 최종 확인(%s 프로필의 설정 파일 값)을 통과한다: 점수·특징값·좌표 정합성·제때 도착", async (profile) => {
    const { events } = await load();
    const config = loadConfig({ profile });
    const event = FallDetectedEvent.parse(events.buildFallEvent({ now: new Date() }));

    const check = verifyFallEvent(event, currentFallConfigResolver(config));
    expect(check).toMatchObject({ verification: "OK", reasons: [], clipIssues: [], isConfigStale: false });
    expect(check.recomputedScore).toBeGreaterThanOrEqual(config.fall.score_threshold);
    expect(classifyLateness(event.sentAt, event.payload.confirmedAt, config.alert.stale_message_min).kind).toBe("ON_TIME");
  });
});

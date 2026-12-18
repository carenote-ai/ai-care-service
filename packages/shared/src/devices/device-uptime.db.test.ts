import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { deviceHeartbeats, devices } from "../db/schema/index.js";
import { TEST_DB_URL, setupQueueTestEnv, type QueueTestEnv } from "../queue/test-env.js";
import { createRecipient, createUser } from "../queue/test-fixtures.js";
import { computeDeviceDayStats, computeRecipientDayStats } from "./device-uptime.js";

// 이슈 #99 할 일 4: 카메라별 가동률과 감지 가능 시간(G-46). 하루 1440분 기준으로 센다.

const DAY_START = new Date("2026-12-07T00:00:00Z");
const at = (minute: number, sec = 0) => new Date(DAY_START.getTime() + minute * 60_000 + sec * 1000);
const TOTAL = 24 * 60;

describe.skipIf(!TEST_DB_URL)("카메라별 가동률과 감지 가능 시간 (#99)", () => {
  let env: QueueTestEnv;
  let recipientId: string;

  beforeAll(async () => {
    env = await setupQueueTestEnv();
    const { agency } = await createUser(env.db);
    recipientId = (await createRecipient(env.db, agency.id)).id;
  });
  afterAll(async () => {
    await env?.close();
  });

  async function camera(label: string): Promise<string> {
    const [row] = await env.db
      .insert(devices)
      .values({ recipientId, location: "BEDROOM", label, status: "ACTIVE", tokenId: randomUUID(), appVersion: "1.0.0" })
      .returning();
    return row!.id;
  }
  const beat = (deviceId: string, receivedAt: Date, state: { cameraOk?: boolean; dark?: boolean } = {}) =>
    ({
      deviceId,
      receivedAt,
      batteryPct: 80,
      isCharging: true,
      temperatureC: 30,
      actualFps: 15,
      isCameraOk: state.cameraOk ?? true,
      isWsConnected: true,
      isTooDark: state.dark ?? false,
    }) as const;

  it("heartbeat가 있던 분의 비율이 가동률이다 (한 분에 여러 건이어도 한 분)", async () => {
    const id = await camera("안방");
    await env.db.insert(deviceHeartbeats).values([
      ...Array.from({ length: 720 }, (_, minute) => beat(id, at(minute, 10))),
      beat(id, at(0, 40)), // 같은 분의 두 번째
    ]);
    const stats = await computeDeviceDayStats(env.db, { deviceId: id, dayStart: DAY_START });
    expect(stats).toMatchObject({ totalMinutes: TOTAL, excludedMinutes: 0, heartbeatMinutes: 720, detectableMinutes: 720 });
    expect(stats.uptimeRatio).toBe(0.5);
  });

  it("감지 가능 시간은 카메라가 정상이고 어둡지 않은 분만 센다. 가동률과는 따로 센다", async () => {
    const id = await camera("거실");
    await env.db.insert(deviceHeartbeats).values([
      ...Array.from({ length: 100 }, (_, minute) => beat(id, at(minute))), // 정상
      ...Array.from({ length: 30 }, (_, minute) => beat(id, at(100 + minute), { dark: true })), // 어두움
      ...Array.from({ length: 20 }, (_, minute) => beat(id, at(130 + minute), { cameraOk: false })), // 카메라 실패
    ]);
    const stats = await computeDeviceDayStats(env.db, { deviceId: id, dayStart: DAY_START });
    expect(stats.heartbeatMinutes).toBe(150);
    expect(stats.detectableMinutes).toBe(100);
    expect(stats.uptimeRatio).toBeCloseTo(150 / TOTAL);
    expect(stats.detectableRatio).toBeCloseTo(100 / TOTAL);
  });

  it("heartbeat가 없던 분(사람이 없어서 움직임이 없던 분 포함)은 감지 불가(어두움)로 세지 않는다", async () => {
    const id = await camera("현관");
    // lastMotionAt이 오래돼도(사람 없음) heartbeat가 있고 카메라가 정상이며 어둡지 않으면 감지 가능하다
    await env.db.insert(deviceHeartbeats).values(Array.from({ length: 60 }, (_, minute) => beat(id, at(minute))));
    const stats = await computeDeviceDayStats(env.db, { deviceId: id, dayStart: DAY_START });
    expect(stats.detectableMinutes).toBe(60);
  });

  it("서버가 꺼져 있던 시간은 분모에서 뺀다", async () => {
    const id = await camera("주방");
    await env.db.insert(deviceHeartbeats).values(Array.from({ length: 600 }, (_, minute) => beat(id, at(minute))));
    // 600분 이후 480분 동안 서버가 꺼져 있었다
    const stats = await computeDeviceDayStats(env.db, { deviceId: id, dayStart: DAY_START, excludedRanges: [{ from: at(599, 30), to: at(1080, 30) }] });
    expect(stats.excludedMinutes).toBe(480);
    expect(stats.uptimeRatio).toBeCloseTo(600 / (TOTAL - 480));
  });

  it("마지막 신호가 분 경계에 있어도 그 분은 빼지 않고, 다시 켠 뒤 첫 신호의 분도 빼지 않는다", async () => {
    const id = await camera("복도");
    await env.db.insert(deviceHeartbeats).values(Array.from({ length: 601 }, (_, minute) => beat(id, at(minute))));
    // 마지막 신호 600:00(정각), 다시 켠 뒤 첫 신호 1080:00. 601~1079분 479분만 꺼져 있었다
    const stats = await computeDeviceDayStats(env.db, { deviceId: id, dayStart: DAY_START, excludedRanges: [{ from: at(600), to: at(1080) }] });
    expect(stats.excludedMinutes).toBe(479);
    expect(stats.heartbeatMinutes).toBe(601);
  });

  it("마지막 신호가 분 중간(분+30초)이면 그 분은 살아 있던 분이라 빼지 않는다", async () => {
    const id = await camera("현관");
    await env.db.insert(deviceHeartbeats).values(Array.from({ length: 601 }, (_, minute) => beat(id, at(minute, 30))));
    // 마지막 신호 600:30, 다시 켠 뒤 첫 신호 1080:30. 601~1079분 479분만 꺼져 있었다
    const stats = await computeDeviceDayStats(env.db, { deviceId: id, dayStart: DAY_START, excludedRanges: [{ from: at(600, 30), to: at(1080, 30) }] });
    expect(stats.excludedMinutes).toBe(479);
    expect(stats.heartbeatMinutes).toBe(601);
  });

  it("서버가 꺼져 있던 시간 안에 온 heartbeat는 세지 않고, 하루 밖의 구간은 무시한다", async () => {
    const id = await camera("방");
    await env.db.insert(deviceHeartbeats).values(Array.from({ length: 10 }, (_, minute) => beat(id, at(minute))));
    const stats = await computeDeviceDayStats(env.db, {
      deviceId: id,
      dayStart: DAY_START,
      excludedRanges: [
        { from: at(-1, 30), to: at(5, 30) },
        { from: at(-100), to: at(-50) },
      ],
    });
    expect(stats.excludedMinutes).toBe(5);
    expect(stats.heartbeatMinutes).toBe(5);
  });

  it("하루가 모두 서버가 꺼져 있던 시간이면 비율이 없다(null)", async () => {
    const id = await camera("서재");
    const stats = await computeDeviceDayStats(env.db, { deviceId: id, dayStart: DAY_START, excludedRanges: [{ from: at(-1, 30), to: at(TOTAL, 30) }] });
    expect(stats.uptimeRatio).toBeNull();
    expect(stats.detectableRatio).toBeNull();
  });

  it("다른 날의 heartbeat는 세지 않는다", async () => {
    const id = await camera("옆방");
    await env.db.insert(deviceHeartbeats).values([beat(id, at(-1)), beat(id, at(TOTAL)), beat(id, at(5))]);
    expect((await computeDeviceDayStats(env.db, { deviceId: id, dayStart: DAY_START })).heartbeatMinutes).toBe(1);
  });

  it("대상자의 카메라마다 따로 계산해 준다", async () => {
    const result = await computeRecipientDayStats(env.db, { recipientId, dayStart: DAY_START });
    expect(result.map((r) => r.label)).toEqual(expect.arrayContaining(["안방", "거실", "현관"]));
    expect(new Set(result.map((r) => r.deviceId)).size).toBe(result.length);
    expect(result.find((r) => r.label === "거실")?.detectableMinutes).toBe(100);
  });
});

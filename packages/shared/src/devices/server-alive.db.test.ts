import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serverAliveMarks } from "../db/schema/index.js";
import { TEST_DB_URL, setupQueueTestEnv, type QueueTestEnv } from "../queue/test-env.js";
import { findServerDownRanges, recordServerAlive } from "./server-alive.js";

// 이슈 #766: 서버 생존 신호와 꺼져 있던 시간. 신호 사이가 `report.server_down_gap_sec`보다 길면 그 사이가 꺼진 시간이다.

const BASE = new Date("2026-12-01T00:00:00Z");
const at = (minute: number) => new Date(BASE.getTime() + minute * 60_000);
const GAP_SEC = 180;

describe.skipIf(!TEST_DB_URL)("서버 생존 신호 (#766)", () => {
  let env: QueueTestEnv;

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  const reset = () => env.db.delete(serverAliveMarks);
  const mark = (minute: number, processId = "api") => ({ processId, aliveAt: at(minute) });

  it("recordServerAlive는 DB 시각으로 한 줄을 남긴다", async () => {
    await reset();
    await recordServerAlive(env.db, "worker");
    const rows = await env.db.select().from(serverAliveMarks);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ processId: "worker" });
    expect(Math.abs(rows[0]!.aliveAt.getTime() - Date.now())).toBeLessThan(60_000);
  });

  it("신호 사이가 기준 이하면 꺼진 시간이 아니고, 넘으면 그 사이가 꺼진 시간이다 (기준과 같은 간격은 켜져 있던 것)", async () => {
    await reset();
    await env.db.insert(serverAliveMarks).values([mark(0), mark(3), mark(6), mark(10), mark(11)]); // 3분(=180초) 간격은 정상, 6→10은 4분 공백
    const ranges = await findServerDownRanges(env.db, { from: at(0), to: at(60), gapSec: GAP_SEC });
    expect(ranges).toEqual([{ from: at(6), to: at(10) }]);
  });

  it("구간 앞뒤 신호까지 보고 이어 붙인다 (하루가 시작되기 전에 꺼졌다가 하루 안에 켜진 경우)", async () => {
    await reset();
    await env.db.insert(serverAliveMarks).values([mark(-600), mark(120), mark(121)]);
    const ranges = await findServerDownRanges(env.db, { from: at(0), to: at(1440), gapSec: GAP_SEC });
    // 마지막 신호(−600분)부터 첫 신호(120분)까지가 꺼진 시간입니다. 구간으로 자르는 일은 가동률 계산이 합니다.
    expect(ranges[0]).toEqual({ from: at(-600), to: at(120) });
  });

  it("API와 워커 중 한쪽만 신호를 남겨도 살아 있던 것으로 본다", async () => {
    await reset();
    await env.db.insert(serverAliveMarks).values([mark(0, "api"), mark(2, "worker"), mark(4, "api"), mark(6, "worker")]);
    expect(await findServerDownRanges(env.db, { from: at(0), to: at(7), gapSec: GAP_SEC })).toEqual([]);
  });

  it("신호가 하나도 없거나 앞뒤 신호가 없으면 꺼진 시간을 알 수 없으므로 빼지 않는다", async () => {
    await reset();
    expect(await findServerDownRanges(env.db, { from: at(0), to: at(1440), gapSec: GAP_SEC })).toEqual([]);
    await env.db.insert(serverAliveMarks).values([mark(500)]); // 하루 안에 신호가 하나뿐
    expect(await findServerDownRanges(env.db, { from: at(0), to: at(1440), gapSec: GAP_SEC })).toEqual([]);
  });
});

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadConfig } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import { classifyLateness, currentFallConfigResolver, verifyFallEvent } from "../devices/fall-verification.js";
import { SEED_IDS } from "../seed/ids.js";
import { buildMockFallEvent, MOCK_FALL_CONFIG_VERSION } from "./mock-fall-event.js";
import { isMockFallEnabled, MOCK_FALL_ROLES } from "./mock-falls.security.js";

// 모의 낙상 이벤트가 이벤트 시뮬레이터의 낙상 이벤트와 같은 규칙인지(명세 F-ADM-05 2번, 부록 B 292번) 서버 쪽에서 확인합니다. DB는 쓰지 않습니다.
// api는 시뮬레이터 패키지에 의존하지 않으므로 `seed/simulator-compat.test.ts`처럼 파일 경로로 불러옵니다.

const simulatorFile = (name: string) => fileURLToPath(new URL(`../../../../tools/device-simulator/src/${name}.ts`, import.meta.url));
const loadSimulatorEvents = async () => (await import(/* @vite-ignore */ simulatorFile("events"))) as { buildFallEvent(context: { now: Date; eventId?: string; configVersion?: string }): unknown };

const config = loadConfig();

describe("모의 낙상 이벤트 (#415)", () => {
  const now = new Date("2026-12-12T05:00:00.000Z");
  const eventId = "11111111-1111-4111-8111-111111111111";

  it("같은 시각·이벤트 ID·설정 버전이면 시뮬레이터의 낙상 이벤트와 같다(점수·특징값·직전 10초 좌표)", async () => {
    const simulator = await loadSimulatorEvents();
    expect(buildMockFallEvent({ now, eventId, configVersion: "v" })).toEqual(simulator.buildFallEvent({ now, eventId, configVersion: "v" }));
  });

  it("서버 최종 확인을 통과하고(OK), 점수가 자동 신고 기준 이상이며, 늦게 도착한 기록이 아니다", () => {
    const event = buildMockFallEvent({ now });
    expect(event.configVersion).toBe(MOCK_FALL_CONFIG_VERSION);
    const check = verifyFallEvent(event, currentFallConfigResolver(config));
    expect(check).toMatchObject({ verification: "OK", reasons: [], isConfigStale: false });
    expect(event.payload.score).toBeGreaterThanOrEqual(config.fall.high_score_threshold);
    expect(classifyLateness(event.sentAt, event.payload.confirmedAt, config.alert.stale_message_min).kind).toBe("ON_TIME");
  });

  it("클립은 형식 버전 2(관절 `[x, y, z, 신뢰도]`)이고 15fps라 섀도 판정이 건너뛰지 않는다(#922)", () => {
    const { clip } = buildMockFallEvent({ now }).payload;
    expect(clip.schemaVersion).toBe(2);
    expect(clip.fps).toBe(15);
    expect(clip.frames).toHaveLength(150);
    expect(clip.frames.every((frame) => Number.isInteger(frame.t) && frame.lm.length === 33 && frame.lm.every((joint) => joint.length === 4))).toBe(true);
    expect(clip.frames.some((frame) => frame.lm.some((joint) => joint[2]! < 0))).toBe(true);
  });

  it("이벤트 ID는 부를 때마다 새로 만든다", () => {
    expect(buildMockFallEvent({ now }).eventId).not.toBe(buildMockFallEvent({ now }).eventId);
  });
});

describe("보안 확인 전 자리 (#415, 부록 B 299번)", () => {
  it("스위치는 정확히 'true'일 때만 켜진다", () => {
    expect(isMockFallEnabled("true")).toBe(true);
    for (const value of [undefined, "", "false", "TRUE", "1", "yes", " true"]) expect(isMockFallEnabled(value), String(value)).toBe(false);
  });

  it("부를 수 있는 역할은 관리자뿐이다", () => {
    expect(MOCK_FALL_ROLES).toEqual(["ADMIN"]);
  });
});

describe("마이그레이션이 켜는 시뮬레이터 기기 (부록 B 294번)", () => {
  it("마이그레이션의 고정 ID가 시드의 시뮬레이터 기기 ID와 같다", () => {
    const sql = readFileSync(fileURLToPath(new URL("../../../../packages/shared/db/migrations/202612092330_mock_fall.sql", import.meta.url)), "utf8");
    expect(sql).toContain(`UPDATE devices SET is_simulator = true WHERE id = '${SEED_IDS.devices.simulator}';`);
  });
});

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { describe, expect, it } from "vitest";
import { buildChainTestConfig, CHAIN_TIMINGS, OFFLINE_TIMINGS } from "./config.js";

const repoConfig = readFileSync(fileURLToPath(new URL("../../../config/detection.yaml", import.meta.url)), "utf8");

describe("buildChainTestConfig", () => {
  it("저장소 설정에서 시험 시간만 바꾼 사본을 만든다", () => {
    const copy = parse(buildChainTestConfig(repoConfig));
    const original = parse(repoConfig);
    expect(copy.profile).toBe("demo");
    expect(copy.profiles.demo.alert).toMatchObject(CHAIN_TIMINGS);
    expect(copy.common.device).toMatchObject(OFFLINE_TIMINGS);
    // 체인 규칙과 상한은 그대로
    expect(copy.common.alert).toEqual(original.common.alert);
    expect(copy.profiles.operation).toEqual(original.profiles.operation);
  });

  it("주석을 남긴다", () => {
    expect(buildChainTestConfig(repoConfig)).toContain("# heartbeat가 이 시간 동안 없으면 끊김");
  });

  it("바꿀 키가 원본에 없으면 새로 만들지 않고 멈춘다", () => {
    expect(() => buildChainTestConfig("profile: demo\ncommon:\n  device: {}\nprofiles:\n  demo:\n    alert: {}\n")).toThrow(/profiles\.demo\.alert\.read_timeout_sec/);
  });
});

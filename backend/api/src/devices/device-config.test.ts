import { DeviceConfigResponse, type FallDetectedEvent } from "@ai-care/contracts";
import { fallConfigSchema, loadAppliedConfig, loadConfig } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { buildMockFallEvent } from "../mock-falls/mock-fall-event.js";
import { buildDeviceConfigResponse, configVersionOf, DETECTOR_KEYS, deviceConfigDetection, fallConfigResolverOf, pickDetectorValues } from "./device-config.js";
import { verifyFallEvent } from "./fall-verification.js";

// 감지 설정 응답과 설정 버전 (명세 02 F-DEV-06, 06장 3-9, 03 F-DET-03 5번, 이슈 #95). DB 없이 도는 부분입니다.
const operation = loadAppliedConfig({ profile: "operation" });
const demo = loadAppliedConfig({ profile: "demo" });
const facts = {
  location: "LIVING_ROOM" as const,
  label: "거실",
  floorLineY: "0.82",
  isDemoModeAllowed: false,
  sleepStart: "22:00:00",
  sleepEnd: "06:00:00",
  liveVideoConsentedAt: new Date("2026-12-01T00:00:00Z"),
};
const versionOf = (applied: typeof operation) => {
  const values = pickDetectorValues(applied.config);
  return { profile: applied.profile, current: { configVersion: configVersionOf(values), values } };
};

describe("감지 설정 응답 (F-DEV-06)", () => {
  it("응답이 계약 DeviceConfigResponse와 맞고, 감지 값·받는 주기·최소 지원 버전이 설정 파일 값이다", () => {
    const data = buildDeviceConfigResponse(versionOf(operation), "1.2.0", facts);
    expect(DeviceConfigResponse.safeParse(data).success).toBe(true);
    expect(data.profile).toBe("operation");
    expect(data.minSupportedAppVersion).toBe("1.2.0");
    expect(data.detection.device.configPollMin).toBe(operation.config.device.config_poll_min);
    expect(data.detection.fall.scoreThreshold).toBe(operation.config.fall.score_threshold);
    expect(data.detection.alert.stillConfirmSec).toBe(operation.config.alert.still_confirm_sec);
    expect(data.device).toEqual({ location: "LIVING_ROOM", label: "거실", floorLineY: 0.82, isDemoModeAllowed: false });
    expect(data.recipient).toEqual({ sleepStart: "22:00", sleepEnd: "06:00", isLiveVideoConsented: true });
  });

  it("프로필을 demo로 바꾸면 기기가 받는 누움 기준 시간이 시연값으로 바뀌고 설정 버전도 바뀐다", () => {
    const op = buildDeviceConfigResponse(versionOf(operation), null, facts);
    const dm = buildDeviceConfigResponse(versionOf(demo), null, facts);
    expect(dm.profile).toBe("demo");
    expect(dm.detection.lying.floorStillMin).toBe(demo.config.lying.floor_still_min);
    expect(dm.detection.lying.floorStillMin).not.toBe(op.detection.lying.floorStillMin);
    expect(dm.detection.lying.nonBedroomStillMin).toBe(demo.config.lying.non_bedroom_still_min);
    expect(dm.detection.lying.daytimeStillMin).toBe(demo.config.lying.daytime_still_min);
    expect(dm.configVersion).not.toBe(op.configVersion);
  });

  it("시연 단계 값(12/15 사용자 결정)이 두 프로필 모두 응답에 나간다 (#669)", () => {
    for (const applied of [operation, demo]) {
      const data = buildDeviceConfigResponse(versionOf(applied), null, facts);
      expect(data.detection.fall.hipDropWindowSec).toBe(1.0);
      expect(data.detection.fall.hipDropRatio).toBe(0.2);
      expect(data.detection.fall.torsoChangeWindowSec).toBe(1.5);
      expect(data.detection.fall.torsoChangeDeg).toBe(40);
      expect(data.detection.device.configPollMin).toBe(5);
      expect(data.detection.fall.stillAfterLyingSec).toBe(5);
      expect(data.detection.alert.stillConfirmSec).toBe(5);
      expect(DeviceConfigResponse.safeParse(data).success).toBe(true);
    }
  });

  it("demo 프로필의 fall 값으로 계산한 이벤트도 서버 재계산이 같은 값을 써서 MISMATCH가 아니다 (#662, #669)", () => {
    const version = configVersionOf(pickDetectorValues(demo.config));
    const resolve = fallConfigResolverOf({ configVersion: version, fall: demo.config.fall }, null);
    expect(resolve(version)?.still_after_lying_sec).toBe(5);
    expect(verifyFallEvent(buildMockFallEvent({ now: new Date(), configVersion: version }), resolve).verification).toBe("OK");
  });

  it("응답에 대상자 이름·주소·번호, 토큰 칸이 없다(허용 목록으로만 만듦)", () => {
    const text = JSON.stringify(buildDeviceConfigResponse(versionOf(operation), null, facts));
    for (const word of ["name", "address", "recipientCode", "phone", "token", "fcm"]) {
      expect(text.toLowerCase()).not.toContain(word.toLowerCase());
    }
  });

  it("바닥 기준선이 없으면 null, 영상 미동의면 false", () => {
    const data = buildDeviceConfigResponse(versionOf(operation), null, { ...facts, floorLineY: null, liveVideoConsentedAt: null });
    expect(data.device.floorLineY).toBeNull();
    expect(data.recipient.isLiveVideoConsented).toBe(false);
  });

  it("감지 값이 하나라도 빠지면 응답을 만들지 않는다(감지 앱에 기본값이 없음)", () => {
    const values = pickDetectorValues(operation.config);
    const fall: Record<string, unknown> = { ...values.fall };
    delete fall.score_threshold;
    expect(() => deviceConfigDetection({ ...values, fall })).toThrow();
  });

  it("낙상 점수 재계산에 쓰는 fall.* 키를 모두 보낸다", () => {
    expect([...DETECTOR_KEYS.fall].sort()).toEqual(Object.keys(fallConfigSchema.shape).sort());
  });

  it("설정 버전은 감지 값이 같으면 같고, 감지 값이 아닌 키를 바꿔도 그대로다", () => {
    const a = configVersionOf(pickDetectorValues(operation.config));
    expect(configVersionOf(pickDetectorValues(loadConfig({ profile: "operation" })))).toBe(a);
    const otherKey = { ...operation.config, report: { ...operation.config.report, llm_timeout_sec: operation.config.report.llm_timeout_sec + 1 } };
    expect(configVersionOf(pickDetectorValues(otherKey))).toBe(a);
    const fallChanged = { ...operation.config, fall: { ...operation.config.fall, score_threshold: operation.config.fall.score_threshold + 1 } };
    expect(configVersionOf(pickDetectorValues(fallChanged))).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{12}$/);
  });

  it("섀도 모델 해시: 설정이 null이면 응답 칸도 null로 늘 싣고, 값이 있으면 그 값을 싣는다 (#651, 06장 3-9)", () => {
    const noModel = { ...operation, config: { ...operation.config, shadow: { ...operation.config.shadow, model_sha256: null } } };
    const empty = buildDeviceConfigResponse(versionOf(noModel), null, facts);
    expect(empty.detection.shadow).toHaveProperty("modelSha256", null);
    // 지금 config/detection.yaml 값: 인프라가 #634에 올린 모델 파일의 해시
    expect(buildDeviceConfigResponse(versionOf(operation), null, facts).detection.shadow.modelSha256).toBe(
      "0b4475dfc484abf53536bb3c87139626ea704660ef447f336ecfafe84d0b2e9c",
    );
    const sha = "0123456789abcdef".repeat(4);
    const withModel = { ...operation, config: { ...operation.config, shadow: { ...operation.config.shadow, model_sha256: sha } } };
    const data = buildDeviceConfigResponse(versionOf(withModel), null, facts);
    expect(DeviceConfigResponse.safeParse(data).success).toBe(true);
    expect(data.detection.shadow.modelSha256).toBe(sha);
  });

  it("섀도 모델 해시가 바뀌면 설정 버전도 바뀐다 (감지 값과 같은 규칙, #651 3번)", () => {
    const a = configVersionOf(pickDetectorValues(operation.config));
    const sha = "0123456789abcdef".repeat(4);
    const changed = { ...operation.config, shadow: { ...operation.config.shadow, model_sha256: sha } };
    const b = configVersionOf(pickDetectorValues(changed));
    expect(b).not.toBe(a);
    const changedAgain = { ...operation.config, shadow: { ...operation.config.shadow, model_sha256: "f".repeat(64) } };
    expect(configVersionOf(pickDetectorValues(changedAgain))).not.toBe(b);
  });
});

describe("설정 버전별 점수 재계산 (03 F-DET-03 5번, #100 완료 조건)", () => {
  type FallEvent = z.infer<typeof FallDetectedEvent>;
  const current = { configVersion: configVersionOf(pickDetectorValues(operation.config)), fall: operation.config.fall };
  // 직전 버전: 점수 기준만 달랐던 설정
  const previousValues = pickDetectorValues({ ...operation.config, fall: { ...operation.config.fall, score_threshold: 80 } });
  const previous = { configVersion: configVersionOf(previousValues), values: JSON.parse(JSON.stringify(previousValues)) as unknown };
  const resolve = fallConfigResolverOf(current, previous);
  const eventWith = (configVersion: string): FallEvent => buildMockFallEvent({ now: new Date(), configVersion });

  it("지금 버전과 직전 버전은 그 버전의 값을 돌려주고, 보관에 없는 버전은 null", () => {
    expect(resolve(current.configVersion)).toEqual(operation.config.fall);
    expect(resolve(previous.configVersion)?.score_threshold).toBe(80);
    expect(resolve("unknown-version")).toBeNull();
  });

  it("직전 버전의 설정으로 계산한 이벤트는 MISMATCH가 아니고, 보관에 없는 버전은 MISMATCH와 설정 오래됨이다", () => {
    expect(verifyFallEvent(eventWith(current.configVersion), resolve).verification).toBe("OK");
    const prev = verifyFallEvent(eventWith(previous.configVersion), resolve);
    expect(prev.verification).toBe("OK");
    expect(prev.isConfigStale).toBe(false);
    expect(prev.recomputedScore).not.toBeNull();
    // 그 버전의 값으로 계산함: 직전 버전의 기준을 모의 점수(82)보다 높이면 점수 미달이 됩니다.
    const strictPrevValues = pickDetectorValues({ ...operation.config, fall: { ...operation.config.fall, score_threshold: 95 } });
    const strict = fallConfigResolverOf(current, { configVersion: "prev-strict", values: strictPrevValues });
    expect(verifyFallEvent(eventWith("prev-strict"), strict).reasons).toEqual(["SCORE_BELOW_THRESHOLD"]);
    const unknown = verifyFallEvent(eventWith("unknown-version"), resolve);
    expect(unknown.verification).toBe("MISMATCH");
    expect(unknown.reasons).toContain("CONFIG_VERSION_UNKNOWN");
    expect(unknown.isConfigStale).toBe(true);
  });

  it("직전 버전 행의 모양이 지금 설정과 맞지 않으면(키가 바뀐 뒤의 옛 행) 보관에 없는 것으로 본다", () => {
    const broken = fallConfigResolverOf(current, { configVersion: "old", values: { fall: { score_threshold: 70 } } });
    expect(broken("old")).toBeNull();
  });
});

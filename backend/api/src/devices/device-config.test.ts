import { DeviceConfigResponse, type FallDetectedEvent } from "@ai-care/contracts";
import { fallConfigSchema, loadAppliedConfig, loadConfig } from "@ai-care/shared";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { buildMockFallEvent } from "../mock-falls/mock-fall-event.js";
import { buildDeviceConfigResponse, configVersionEntryFor, configVersionOf, DETECTOR_KEYS, deviceConfigDetection, fallConfigOfStored, fallConfigResolverOf, pickDetectorValues, withStoredFallConfigs } from "./device-config.js";
import { recomputeFallScore, verifyFallEvent } from "./fall-verification.js";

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
  recipientStatus: "ACTIVE" as const,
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
    // 감지 앱의 발열 대응·카메라 실패 판단 기준(02 F-DEV-04, #118)
    expect(data.detection.device.highTempC).toBe(operation.config.device.high_temp_c);
    expect(data.detection.device.cameraFailMin).toBe(operation.config.device.camera_fail_min);
    expect(data.device).toEqual({ location: "LIVING_ROOM", label: "거실", floorLineY: 0.82, isDemoModeAllowed: false });
    expect(data.recipient).toEqual({ sleepStart: "22:00", sleepEnd: "06:00", isLiveVideoConsented: true, status: "ACTIVE" });
  });

  it("대상자 운영 상태를 recipient.status로 그대로 싣는다. 감지 앱이 ACTIVE가 아니면 \"운영 준비 중\"을 보인다 (F-DEV-06 2번, #958)", () => {
    for (const recipientStatus of ["PREPARING", "ACTIVE", "INACTIVE"] as const) {
      const data = buildDeviceConfigResponse(versionOf(operation), null, { ...facts, recipientStatus });
      expect(data.recipient.status).toBe(recipientStatus);
    }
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

  it("묶음을 고르지 않으면(처음 값 normal) 두 프로필 모두 '보통' 값과 requireLying true가 나가고, 설정 받는 주기는 5분이다 (#669 되돌림, #673)", () => {
    for (const applied of [operation, demo]) {
      const data = buildDeviceConfigResponse({ profile: applied.profile, current: configVersionEntryFor(applied.config, "normal") }, null, facts);
      expect(data.detection.fall.hipDropWindowSec).toBe(0.5);
      expect(data.detection.fall.hipDropRatio).toBe(0.3);
      expect(data.detection.fall.torsoChangeWindowSec).toBe(1.0);
      expect(data.detection.fall.torsoChangeDeg).toBe(50);
      expect(data.detection.fall.stillAfterLyingSec).toBe(30);
      expect(data.detection.alert.stillConfirmSec).toBe(30);
      expect(data.detection.fall.requireLying).toBe(true);
      expect(data.detection.device.configPollMin).toBe(5);
      expect(DeviceConfigResponse.safeParse(data).success).toBe(true);
    }
  });

  it("묶음을 고르면 일곱 키가 그 묶음 값이고 설정 버전이 바뀐다. sit만 requireLying이 false다 (#673)", () => {
    const versions = new Set<string>();
    for (const preset of ["sit", "high", "normal", "low"] as const) {
      const entry = configVersionEntryFor(operation.config, preset);
      versions.add(entry.configVersion);
      const data = buildDeviceConfigResponse({ profile: "operation", current: entry }, null, facts);
      const values = operation.config.fall_sensitivity.presets[preset];
      expect(data.configVersion).toBe(entry.configVersion);
      expect(data.detection.fall).toMatchObject({
        hipDropWindowSec: values.fall.hip_drop_window_sec,
        hipDropRatio: values.fall.hip_drop_ratio,
        torsoChangeWindowSec: values.fall.torso_change_window_sec,
        torsoChangeDeg: values.fall.torso_change_deg,
        stillAfterLyingSec: values.fall.still_after_lying_sec,
        requireLying: preset !== "sit",
        scoreThreshold: operation.config.fall.score_threshold,
      });
      expect(data.detection.alert.stillConfirmSec).toBe(values.alert.still_confirm_sec);
      expect(data.detection.lying.torsoAngleDeg).toBe(60);
    }
    expect(versions.size).toBe(4);
  });

  it("demo 프로필의 fall 값으로 계산한 이벤트도 서버 재계산이 같은 값을 써서 MISMATCH가 아니다 (#662, #669)", () => {
    const version = configVersionOf(pickDetectorValues(demo.config));
    const resolve = fallConfigResolverOf({ configVersion: version, fall: demo.config.fall }, null);
    expect(resolve(version)?.still_after_lying_sec).toBe(demo.config.fall.still_after_lying_sec);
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
    // 지금 config/detection.yaml 값: MLflow fall-filter @champion(15fps, #805) 모델 파일의 해시
    expect(buildDeviceConfigResponse(versionOf(operation), null, facts).detection.shadow.modelSha256).toBe(
      "79dbad8656aceb17cd4b8f00fafadab1ae2a077179c2d75177dac215a5e06116",
    );
    const sha = "0123456789abcdef".repeat(4);
    const withModel = { ...operation, config: { ...operation.config, shadow: { ...operation.config.shadow, model_sha256: sha } } };
    const data = buildDeviceConfigResponse(versionOf(withModel), null, facts);
    expect(DeviceConfigResponse.safeParse(data).success).toBe(true);
    expect(data.detection.shadow.modelSha256).toBe(sha);
  });

  it("영상 송출 화질을 detection.live로 싣고, 값은 설정 파일의 live.video_*다. 바꾸면 설정 버전도 바뀐다 (F-LIVE-03 7번, 부록 B 365번, #1019)", () => {
    const data = buildDeviceConfigResponse(versionOf(operation), null, facts);
    expect(DeviceConfigResponse.safeParse(data).success).toBe(true);
    expect(data.detection).toHaveProperty("live", { videoWidth: 640, videoHeight: 480, videoFps: 15, streamResumeHoldSec: 120 });
    const a = configVersionOf(pickDetectorValues(operation.config));
    const changed = { ...operation.config, live: { ...operation.config.live, video_fps: 10 } };
    expect(configVersionOf(pickDetectorValues(changed))).not.toBe(a);
    // 서버만 쓰는 live 키(끊김 전환·wsTicket 유효시간)는 싣지 않습니다.
    expect(Object.keys(data.detection.live as object).sort()).toEqual(["streamResumeHoldSec", "videoFps", "videoHeight", "videoWidth"]);
  });

  it("느려짐 뒤 송출 재개 지연을 detection.live.streamResumeHoldSec로 싣고, 바꾸면 설정 버전도 바뀐다 (F-DET-07, 부록 B 366번, #1017)", () => {
    const data = buildDeviceConfigResponse(versionOf(operation), null, facts);
    expect(data.detection.live?.streamResumeHoldSec).toBe(operation.config.live.stream_resume_hold_sec);
    const a = configVersionOf(pickDetectorValues(operation.config));
    const changed = { ...operation.config, live: { ...operation.config.live, stream_resume_hold_sec: 60 } };
    expect(configVersionOf(pickDetectorValues(changed))).not.toBe(a);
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

describe("보관한 어느 버전이든 찾는 재계산 (03 F-DET-03 4번, 부록 B 327번, #673)", () => {
  type FallEvent = z.infer<typeof FallDetectedEvent>;
  const eventWith = (configVersion: string): FallEvent => buildMockFallEvent({ now: new Date(), configVersion });
  const entries = Object.fromEntries((["sit", "high", "normal", "low"] as const).map((preset) => [preset, configVersionEntryFor(operation.config, preset)]));
  // DB 보관을 흉내 냅니다: 버전 → 감지 값(JSON으로 한 번 오간 값).
  const stored = new Map(Object.values(entries).map((e) => [e.configVersion, JSON.parse(JSON.stringify(e.values)) as unknown]));

  it("지금·직전에 없는 버전은 보관에서 찾아 그 버전의 값으로 다시 계산한다. 보관에도 없으면 null", async () => {
    const lookups: string[] = [];
    const base = fallConfigResolverOf({ configVersion: entries.low!.configVersion, fall: operation.config.fall }, null);
    const resolve = withStoredFallConfigs(base, async (version) => {
      lookups.push(version);
      return stored.get(version) ?? null;
    });
    const high = await resolve(entries.high!.configVersion);
    expect(high).toEqual({ ...operation.config.fall, ...operation.config.fall_sensitivity.presets.high.fall });
    expect((await resolve(entries.sit!.configVersion))?.require_lying).toBe(false);
    // 지금 버전은 DB를 읽지 않고, 찾은 버전은 다시 읽지 않습니다. 없는 버전은 매번 다시 봅니다(다른 파드가 곧 넣을 수 있음).
    expect(resolve(entries.low!.configVersion)).toEqual(operation.config.fall);
    await resolve(entries.high!.configVersion);
    expect(await resolve("not-kept")).toBeNull();
    expect(await resolve("not-kept")).toBeNull();
    expect(lookups).toEqual([entries.high!.configVersion, entries.sit!.configVersion, "not-kept", "not-kept"]);
  });

  it("여러 번 바꾼 뒤에도 옛 버전 이벤트는 그 버전 값으로 다시 계산한다(설정 오래됨이 아님)", async () => {
    const resolve = withStoredFallConfigs(fallConfigResolverOf({ configVersion: entries.normal!.configVersion, fall: operation.config.fall }, null), async (v) => stored.get(v) ?? null);
    for (const [preset, entry] of Object.entries(entries) as [keyof typeof entries, (typeof entries)[string]][]) {
      const event = eventWith(entry!.configVersion);
      const fall = await resolve(entry!.configVersion);
      const versionFall = { ...operation.config.fall, ...operation.config.fall_sensitivity.presets[preset as "sit" | "high" | "normal" | "low"].fall };
      expect(fall).toEqual(versionFall);
      const check = verifyFallEvent(event, () => fall);
      expect(check.isConfigStale).toBe(false);
      expect(check.reasons).not.toContain("CONFIG_VERSION_UNKNOWN");
      // 계산식은 그대로이고, 값만 그 버전의 것입니다.
      expect(check.recomputedScore).toBe(recomputeFallScore(event.payload.features, event.payload.score, versionFall));
    }
    // 모의 낙상(기본 특징값)은 처음 값(보통) 버전에서 통과합니다.
    expect(verifyFallEvent(eventWith(entries.normal!.configVersion), () => operation.config.fall).verification).toBe("OK");
    const fall = await resolve("unknown-version");
    expect(verifyFallEvent(eventWith("unknown-version"), () => fall)).toMatchObject({ verification: "MISMATCH", reasons: ["CONFIG_VERSION_UNKNOWN"], isConfigStale: true });
  });

  it("require_lying을 더하기 전의 보관 행은 그 칸을 true로 읽는다(배포 직후 옛 버전 이벤트가 MISMATCH가 되지 않게)", () => {
    const oldFall: Record<string, unknown> = { ...operation.config.fall };
    delete oldFall.require_lying;
    expect(fallConfigOfStored({ fall: oldFall })).toEqual({ ...oldFall, require_lying: true });
    expect(fallConfigOfStored({ fall: { ...oldFall, require_lying: "yes" } })).toBeNull();
  });

  it("clip_after_sec을 더하기 전의 보관 행은 그 칸을 0으로 읽는다(옛 감지 앱의 직전 10초 클립이 MISMATCH가 되지 않게, #785)", () => {
    const oldFall: Record<string, unknown> = { ...operation.config.fall, clip_before_sec: 10 };
    delete oldFall.clip_after_sec;
    expect(fallConfigOfStored({ fall: oldFall })).toEqual({ ...oldFall, clip_after_sec: 0 });
    expect(fallConfigOfStored({ fall: { ...oldFall, clip_after_sec: -1 } })).toBeNull();
  });
});

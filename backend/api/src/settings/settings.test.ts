import { describe, expect, it } from "vitest";
import { DetectionProfile, DetectionSettingsResponse } from "@ai-care/contracts";
import { FALL_SENSITIVITY_PRESETS, PROFILE_NAMES, loadAppliedConfig, loadConfig } from "@ai-care/shared";
import { detectionSettingsOf } from "./settings.service.js";

// 설정값 조회의 응답 내용 (이슈 #198 완료 조건 "값이 config/detection.yaml의 현재 프로필 값과 같다"). DB 없이 돕니다.
// 설정 로더가 돌려준 값이 파일의 공통 값 + 그 프로필 값과 같다는 것은 `packages/shared/src/config/config.test.ts`가 확인합니다.
// 여기서는 응답의 줄이 로더의 값과 하나도 빠짐없이 같은지 봅니다.

/** 로더의 설정을 `구역.키` → 값으로 폅니다(시험용 기대값). */
function expectedOf(profile: (typeof PROFILE_NAMES)[number]): Record<string, unknown> {
  const expected: Record<string, unknown> = {};
  for (const [section, values] of Object.entries(loadConfig({ profile }))) {
    for (const [key, value] of Object.entries(values)) {
      // 민감도 묶음별 값은 표에 싣지 않고 `GET /settings/fall-sensitivity`가 보입니다(#673).
      if (section === "fall_sensitivity" && key === "presets") continue;
      expected[`${section}.${key}`] = value;
    }
  }
  return expected;
}

/** 시각·버전이 아닌 문자열을 받는 키와 그 형식. 키를 더하려면 응답에 실어도 되는 값인지 먼저 확인합니다. */
const STRING_FORMAT_EXCEPTIONS: Record<string, RegExp> = {
  "shadow.model_sha256": /^[0-9a-f]{64}$/,
  // 민감도 처음 값(#673)은 묶음 이름입니다. `sit`(시연)은 처음 값이 될 수 없습니다.
  "fall_sensitivity.default_preset": new RegExp(`^(${FALL_SENSITIVITY_PRESETS.filter((name) => name !== "sit").join("|")})$`),
};

describe("설정값 조회 응답 (#198)", () => {
  it("contracts의 프로필 목록이 설정 로더의 프로필 목록과 같다", () => {
    expect(DetectionProfile.options).toEqual([...PROFILE_NAMES]);
  });

  it.each(PROFILE_NAMES)("%s 프로필: 줄이 설정 파일의 그 프로필 값과 하나도 빠짐없이 같다", (profile) => {
    const data = detectionSettingsOf(loadAppliedConfig({ profile }));
    expect(data.profile).toBe(profile);
    const actual = new Map(data.items.map((item) => [item.key, item.value]));
    expect(actual.size).toBe(data.items.length); // 같은 키가 두 번 나오지 않음
    expect(Object.fromEntries(actual)).toEqual(expectedOf(profile));
  });

  it("시연 프로필의 알림 타이머는 시연값이고 운영 프로필의 값은 섞이지 않는다", () => {
    const demo = new Map(detectionSettingsOf(loadAppliedConfig({ profile: "demo" })).items.map((i) => [i.key, i.value]));
    const operation = new Map(detectionSettingsOf(loadAppliedConfig({ profile: "operation" })).items.map((i) => [i.key, i.value]));
    expect(demo.get("alert.read_timeout_sec")).toBe(loadConfig({ profile: "demo" }).alert.read_timeout_sec);
    expect(demo.get("alert.read_timeout_sec")).not.toBe(operation.get("alert.read_timeout_sec"));
    expect([...demo.keys()].some((key) => key.startsWith("profiles.") || key.startsWith("common."))).toBe(false);
  });

  it("응답은 계약 형식이고 줄에는 `key`·`value`만 있다(허용 목록)", () => {
    const data = detectionSettingsOf(loadAppliedConfig());
    expect(DetectionSettingsResponse.safeParse(data).success).toBe(true);
    expect(Object.keys(data).sort()).toEqual(["items", "profile"]);
    for (const item of data.items) expect(Object.keys(item).sort()).toEqual(["key", "value"]);
  });

  it("예외 형식은 소문자 16진수 64자만 받는다(설정 파일 주석의 형식)", () => {
    const sha256 = STRING_FORMAT_EXCEPTIONS["shadow.model_sha256"]!;
    const lower = "0b4475dfc484abf53536bb3c87139626ea704660ef447f336ecfafe84d0b2e9c";
    expect(lower).toMatch(sha256);
    expect(lower.toUpperCase()).not.toMatch(sha256);
    expect(lower.slice(1)).not.toMatch(sha256);
  });

  it("환경변수와 비밀값이 섞이지 않는다", () => {
    const names = ["AUTH_JWT_SECRET", "DB_URL", "DISCORD_WEBHOOK_URL", "FIELD_ENCRYPTION_KMS_KEY_ID"];
    const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
    const marker = "settings-test-secret-marker";
    try {
      for (const name of names) process.env[name] = `${marker}-${name}`;
      const data = detectionSettingsOf(loadAppliedConfig());
      expect(JSON.stringify(data)).not.toContain(marker);
      // 문자열 값은 시각(`10:00`)이나 버전(`1.2.0`)뿐입니다. 주소·키·ARN 같은 문자열 설정이 파일에 생기면 여기서 걸려, 응답에 실어도 되는지 사람이 보게 합니다.
      // 예외는 아래 키만 그 형식으로 받습니다. `shadow.model_sha256`은 감지 앱에 내려주는 공개 모델 파일의 SHA-256(소문자 16진수 64자, 비밀값 아님, #651·PR #687)입니다.
      const strings = data.items.filter((item) => typeof item.value === "string");
      for (const item of strings) expect(item.value, item.key).toMatch(STRING_FORMAT_EXCEPTIONS[item.key] ?? /^(\d{2}:\d{2}|\d+\.\d+\.\d+)$/);
    } finally {
      for (const name of names) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
      }
    }
  });
});

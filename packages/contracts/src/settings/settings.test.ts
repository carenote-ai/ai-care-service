import { describe, expect, it } from "vitest";
import { DetectionProfile, DetectionSettingsResponse } from "./index.js";

// 설정값 조회 응답 형식 (명세 F-ADM-04, 이슈 #198). 시험용 가상 값입니다.

describe("프로필 `DetectionProfile`", () => {
  it("운영(`operation`)과 시연(`demo`) 둘뿐이다", () => {
    expect(DetectionProfile.options).toEqual(["operation", "demo"]);
  });
});

describe("`GET /settings/detection`", () => {
  it("프로필과 설정값 줄을 읽는다(숫자, 문자열, 불리언, 숫자 목록, 비어 있음)", () => {
    const data = {
      profile: "operation",
      items: [
        { key: "alert.read_timeout_sec", value: 60 },
        { key: "alert.send_retry_delays_sec", value: [2, 5] },
        { key: "alert.escalation_hard_limit_sec", value: null },
        { key: "report.daily_batch_time", value: "10:00" },
        { key: "fall.hip_drop_ratio", value: 0.3 },
        { key: "example.is_enabled", value: true },
      ],
    };
    expect(DetectionSettingsResponse.parse(data)).toEqual(data);
  });

  it("모르는 프로필은 받지 않는다", () => {
    expect(DetectionSettingsResponse.safeParse({ profile: "staging", items: [] }).success).toBe(false);
  });

  it("키가 비었거나 값이 객체면 받지 않는다", () => {
    expect(DetectionSettingsResponse.safeParse({ profile: "demo", items: [{ key: "", value: 1 }] }).success).toBe(false);
    expect(DetectionSettingsResponse.safeParse({ profile: "demo", items: [{ key: "alert", value: { read_timeout_sec: 15 } }] }).success).toBe(false);
    expect(DetectionSettingsResponse.safeParse({ profile: "demo", items: [{ key: "alert.x", value: ["a"] }] }).success).toBe(false);
  });

  it("서버가 칸을 더 보내도 읽는다(옛 화면이 새 응답을 읽음)", () => {
    expect(DetectionSettingsResponse.safeParse({ profile: "demo", items: [{ key: "a.b", value: 1, note: "x" }], configVersion: "1" }).success).toBe(true);
  });
});

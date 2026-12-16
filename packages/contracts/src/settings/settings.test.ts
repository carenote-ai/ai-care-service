import { describe, expect, it } from "vitest";
import { LlmTask } from "../enums/index.js";
import {
  DetectionProfile,
  DetectionSettingsResponse,
  FallSensitivityPreset,
  FallSensitivityPresetValues,
  FallSensitivityResponse,
  FallSensitivityUpdateRequest,
  FallSensitivityUpdateResponse,
  LlmModelSettingsResponse,
  LlmModelUpdateRequest,
  LlmModelUpdateResponse,
} from "./index.js";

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

describe("LLM 모델 별칭 `GET·PUT /settings/llm-models` (F-ADM-04, #417)", () => {
  const line = { task: "DAILY_REPORT", modelAlias: "ollama", defaultModel: "report", isDefault: false, updatedAt: "2026-12-12T10:00:00+09:00" };
  const data = {
    allowedModels: ["report", "chat", "ollama"],
    tasks: [
      { task: "DOCUMENT_EXTRACT", modelAlias: "report", defaultModel: "report", isDefault: true, updatedAt: null },
      line,
      { task: "CHAT", modelAlias: "chat", defaultModel: "chat", isDefault: true, updatedAt: null },
    ],
  };

  it("`LlmTask`는 세 값이다", () => {
    expect(LlmTask.options).toEqual(["DOCUMENT_EXTRACT", "DAILY_REPORT", "CHAT"]);
  });

  it("명세 06장 3-10의 응답 예시를 읽는다", () => {
    expect(LlmModelSettingsResponse.parse(data)).toEqual(data);
  });

  it.each(["task", "modelAlias", "defaultModel", "isDefault", "updatedAt"])("`tasks[]`에서 %s가 빠지면 실패한다", (field) => {
    const rest: Record<string, unknown> = { ...line };
    delete rest[field];
    expect(LlmModelSettingsResponse.safeParse({ ...data, tasks: [rest] }).success).toBe(false);
  });

  it("`allowedModels`가 빠지거나 `LlmTask`가 아닌 작업이면 실패한다", () => {
    expect(LlmModelSettingsResponse.safeParse({ tasks: data.tasks }).success).toBe(false);
    expect(LlmModelSettingsResponse.safeParse({ ...data, tasks: [{ ...line, task: "TRANSLATE" }] }).success).toBe(false);
  });

  it("`PUT` 응답은 `tasks`의 한 줄이다", () => {
    expect(LlmModelUpdateResponse.parse(line)).toEqual(line);
  });

  it("`PUT` 요청은 별칭이나 `null`(처음 값으로)을 받는다", () => {
    expect(LlmModelUpdateRequest.parse({ modelAlias: "ollama" })).toEqual({ modelAlias: "ollama" });
    expect(LlmModelUpdateRequest.parse({ modelAlias: null })).toEqual({ modelAlias: null });
  });

  it("`PUT` 요청은 모르는 필드, 빈 별칭, 빠진 `modelAlias`를 거부한다", () => {
    expect(LlmModelUpdateRequest.safeParse({ modelAlias: "ollama", baseUrl: "http://x" }).success).toBe(false);
    expect(LlmModelUpdateRequest.safeParse({ modelAlias: "" }).success).toBe(false);
    expect(LlmModelUpdateRequest.safeParse({}).success).toBe(false);
  });
});

describe("낙상 감지 민감도 `GET·PUT /settings/fall-sensitivity` (F-ADM-04, #672)", () => {
  // 명세 06장 3-12의 응답 예시 그대로입니다.
  const preset = (fall: Record<string, unknown>, stillConfirmSec: number) => ({ fall, alert: { stillConfirmSec } });
  const data = {
    preset: "high",
    defaultPreset: "normal",
    isDefault: false,
    presets: {
      sit: preset({ hipDropWindowSec: 1.0, hipDropRatio: 0.2, torsoChangeWindowSec: 1.5, torsoChangeDeg: 40, stillAfterLyingSec: 5, requireLying: false }, 5),
      high: preset({ hipDropWindowSec: 1.0, hipDropRatio: 0.2, torsoChangeWindowSec: 1.5, torsoChangeDeg: 40, stillAfterLyingSec: 5, requireLying: true }, 5),
      normal: preset({ hipDropWindowSec: 0.5, hipDropRatio: 0.3, torsoChangeWindowSec: 1.0, torsoChangeDeg: 50, stillAfterLyingSec: 30, requireLying: true }, 30),
      low: preset({ hipDropWindowSec: 0.4, hipDropRatio: 0.35, torsoChangeWindowSec: 1.0, torsoChangeDeg: 60, stillAfterLyingSec: 60, requireLying: true }, 60),
    },
    updatedBy: "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e",
    updatedAt: "2026-12-15T10:00:00+09:00",
  };

  it("`FallSensitivityPreset`는 `sit`·`high`·`normal`·`low` 넷이다", () => {
    expect(FallSensitivityPreset.options).toEqual(["sit", "high", "normal", "low"]);
  });

  it("명세 06장 3-12의 응답 예시를 읽는다", () => {
    expect(FallSensitivityResponse.parse(data)).toEqual(data);
  });

  it("저장된 줄이 없으면 `updatedBy`·`updatedAt`이 `null`이다", () => {
    const empty = { ...data, preset: "normal", isDefault: true, updatedBy: null, updatedAt: null };
    expect(FallSensitivityResponse.parse(empty)).toEqual(empty);
  });

  it.each(["preset", "defaultPreset", "isDefault", "presets", "updatedBy", "updatedAt"])("%s가 빠지면 실패한다", (field) => {
    const rest: Record<string, unknown> = { ...data };
    delete rest[field];
    expect(FallSensitivityResponse.safeParse(rest).success).toBe(false);
  });

  it("묶음이 하나라도 빠지거나 모르는 묶음 이름이면 실패한다", () => {
    const withoutSit: Record<string, unknown> = { ...data.presets };
    delete withoutSit.sit;
    expect(FallSensitivityResponse.safeParse({ ...data, presets: withoutSit }).success).toBe(false);
    expect(FallSensitivityResponse.safeParse({ ...data, presets: { ...data.presets, extreme: data.presets.high } }).success).toBe(false);
    expect(FallSensitivityResponse.safeParse({ ...data, preset: "extreme" }).success).toBe(false);
  });

  it("묶음의 일곱 키가 하나라도 빠지면 실패한다", () => {
    for (const key of Object.keys(data.presets.high.fall)) {
      const fall: Record<string, unknown> = { ...data.presets.high.fall };
      delete fall[key];
      expect(FallSensitivityPresetValues.safeParse({ ...data.presets.high, fall }).success, key).toBe(false);
    }
    expect(FallSensitivityPresetValues.safeParse({ fall: data.presets.high.fall, alert: {} }).success).toBe(false);
  });

  it("`PUT` 응답은 조회와 같다", () => {
    expect(FallSensitivityUpdateResponse.parse(data)).toEqual(data);
  });

  it("`PUT` 요청은 네 묶음 이름만 받는다", () => {
    for (const name of ["sit", "high", "normal", "low"]) expect(FallSensitivityUpdateRequest.parse({ preset: name })).toEqual({ preset: name });
    expect(FallSensitivityUpdateRequest.safeParse({ preset: "extreme" }).success).toBe(false);
  });

  it("`PUT` 요청은 빠진 `preset`, 문자열이 아닌 값, 모르는 필드를 거부한다", () => {
    expect(FallSensitivityUpdateRequest.safeParse({}).success).toBe(false);
    expect(FallSensitivityUpdateRequest.safeParse({ preset: 1 }).success).toBe(false);
    expect(FallSensitivityUpdateRequest.safeParse({ preset: "high", hipDropRatio: 0.1 }).success).toBe(false);
  });
});

import { describe, expect, it } from "vitest";
import { LlmTask } from "../enums/index.js";
import { DetectionProfile, DetectionSettingsResponse, LlmModelSettingsResponse, LlmModelUpdateRequest, LlmModelUpdateResponse } from "./index.js";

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

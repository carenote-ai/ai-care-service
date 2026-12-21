import { buildVisitLogSchemaResponse, type VisitLogSchemaResponse } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { durationMinutes, emptyDraft, formFieldsOf, reasonText, requestFieldsOf, validateCreate, visibleFields, visitDateLabel, visitDateOptions } from "./form.js";
import { isRuleAlertValue } from "./view.js";

describe("formFieldsOf: 정의 응답만으로 칸을 만든다", () => {
  it("새 칸(선택형·숫자)이 정의 순서대로 생기고, 화면 이름이 없으면 칸 이름을 쓴다", () => {
    const base = buildVisitLogSchemaResponse(7);
    const schema = {
      ...base,
      fields: [
        ...base.fields,
        { name: "bathAssist", choices: ["DONE", "NOT_DONE"], serviceType: null, isAlwaysRequired: false },
        { name: "weightKg", choices: null, serviceType: "VISIT", isAlwaysRequired: false },
      ],
      jsonSchema: { ...base.jsonSchema, properties: { ...(base.jsonSchema.properties as object), weightKg: { anyOf: [{ type: "number" }, { type: "null" }] } } },
    } as unknown as VisitLogSchemaResponse;
    const fields = formFieldsOf(schema);
    expect(fields.find((f) => f.name === "bathAssist")).toMatchObject({ kind: "choice", label: "bathAssist", serviceType: null });
    expect(fields.find((f) => f.name === "weightKg")).toMatchObject({ kind: "number", serviceType: "VISIT" });
    const { common, typed } = visibleFields(fields, "VISIT");
    expect(common.map((f) => f.name)).toContain("bathAssist");
    expect(typed.map((f) => f.name)).toContain("weightKg");
    expect(visibleFields(fields, "PHONE").typed.map((f) => f.name)).not.toContain("weightKg");
  });

  it("계약의 칸 형식을 읽는다(정수·실수·예아니오·선택형)", () => {
    const fields = formFieldsOf(buildVisitLogSchemaResponse(7));
    const kind = (name: string) => fields.find((f) => f.name === name)?.kind;
    expect(kind("mealCount")).toBe("integer");
    expect(kind("temperatureC")).toBe("number");
    expect(kind("addressConfirmed")).toBe("boolean");
    expect(kind("health")).toBe("choice");
  });
});

describe("requestFieldsOf", () => {
  it("지금 제공 형태에 맞지 않는 칸은 null로 보낸다", () => {
    const schema = buildVisitLogSchemaResponse(7);
    const out = requestFieldsOf(schema, { serviceType: "PHONE", fallRiskEnv: "NEEDS_FIX", callResult: "ANSWERED" });
    expect(out.fallRiskEnv).toBeNull();
    expect(out.callResult).toBe("ANSWERED");
  });
});

describe("durationMinutes", () => {
  it("소요 시간을 분으로, 자정을 넘기면 다음 날로 본다", () => {
    expect(durationMinutes("10:00", "10:40")).toBe(40);
    expect(durationMinutes("23:50", "00:10")).toBe(20);
    expect(durationMinutes("10:00", null)).toBeNull();
  });
});

describe("isRuleAlertValue (규칙 알림 강조)", () => {
  it("위기 언급, 미수신 2회 이상, 음성 이상만 참", () => {
    expect(isRuleAlertValue("emotion", "CRISIS_MENTION")).toBe(true);
    expect(isRuleAlertValue("emotion", "DEPRESSED_LONELY")).toBe(false);
    expect(isRuleAlertValue("missedCallCount", 2)).toBe(true);
    expect(isRuleAlertValue("missedCallCount", 1)).toBe(false);
    expect(isRuleAlertValue("voiceAbnormality", "DELAYED")).toBe(true);
    expect(isRuleAlertValue("voiceAbnormality", "NONE")).toBe(false);
    expect(isRuleAlertValue("voiceAbnormality", null)).toBe(false);
  });
});

describe("visitDateOptions: 일자 고르기 목록(이슈 655)", () => {
  it("오늘부터 정해진 날 수 전까지, 최근 날짜가 위이고 오늘에는 '오늘'이 붙는다", () => {
    const options = visitDateOptions("2026-12-14", 2, "2026-12-14");
    expect(options).toEqual([
      { value: "2026-12-14", label: "12월 14일 (월) 오늘" },
      { value: "2026-12-13", label: "12월 13일 (일)" },
      { value: "2026-12-12", label: "12월 12일 (토)" },
    ]);
  });

  it("지금 값이 목록 밖이면(오래된 기록 수정) 맨 아래에 함께 둔다", () => {
    const options = visitDateOptions("2026-12-14", 1, "2026-12-01");
    expect(options.at(-1)).toEqual({ value: "2026-12-01", label: visitDateLabel("2026-12-01", "2026-12-14") });
    expect(options.at(-1)!.label).toBe("12월 1일 (화)");
  });
});

describe("validateCreate: 비운 칸의 형식 사유(이슈 1052)", () => {
  it("제공 형태를 고르지 않으면 형식 안내가 아니라 '필수 항목입니다.'다", () => {
    const schema = buildVisitLogSchemaResponse(7);
    const draft = { ...emptyDraft(schema, "2026-12-21"), serviceType: null };
    const problem = validateCreate(schema, draft, "00000000-0000-4000-8000-000000000001", "2026-12-21").find((p) => p.field === "serviceType");
    expect(problem?.reason).toBe("REQUIRED");
    expect(reasonText(problem!.reason)).toBe("필수 항목입니다.");
  });
});

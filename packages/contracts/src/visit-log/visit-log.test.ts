import { describe, expect, it } from "vitest";
import { readRepoFile, section, tableRows, without } from "../test-helpers.js";
import { VISIT_LOG_CHOICES, VisitLogFields } from "./index.js";

const evalReadme = readRepoFile("eval", "README.md");
const evalSchema = JSON.parse(readRepoFile("eval", "schema", "visit_log.schema.json")) as {
  required: string[];
  properties: Record<string, { enum?: (string | null)[] }>;
};

const sample = {
  recipientCode: "R-001",
  recipientName: "가상대상자01",
  careWorkerName: "가상지원사01",
  visitDate: "2026-12-01",
  startTime: "10:05",
  endTime: "10:40",
  serviceType: "VISIT",
  health: "GOOD",
  mealStatus: "CONFIRMED",
  mealCount: 2,
  medication: "TAKEN",
  emotion: "STABLE",
  specialNote: "NONE",
  memo: "아침과 점심을 드셨음.",
  temperatureC: 36.4,
  systolicBp: 124,
  diastolicBp: 78,
  fallRiskEnv: "OK",
  fireHeating: "OK",
  cameraStatus: "OK",
  callResult: null,
  missedCallCount: null,
  voiceAbnormality: null,
};

describe("안부확인 입력 항목 정의", () => {
  it("eval/README.md의 선택지 값과 같다", () => {
    const rows = tableRows(section(evalReadme, "선택지 값"));
    expect(rows.length).toBe(Object.keys(VISIT_LOG_CHOICES).length);
    for (const [fieldCell, valueCell] of rows) {
      const field = fieldCell?.replaceAll("`", "") as keyof typeof VISIT_LOG_CHOICES;
      const values = [...(valueCell ?? "").matchAll(/`([A-Z_]+)`=/g)].map((m) => m[1]);
      expect([...VISIT_LOG_CHOICES[field].options], field).toEqual(values);
    }
  });

  it("eval/schema의 필드와 선택지가 같다 (addressConfirmed 포함)", () => {
    expect(Object.keys(evalSchema.properties).sort()).toEqual(Object.keys(VisitLogFields.shape).sort());
    for (const [field, choice] of Object.entries(VISIT_LOG_CHOICES)) {
      const evalValues = (evalSchema.properties[field]?.enum ?? []).filter((value) => value !== null);
      expect(evalValues, field).toEqual([...choice.options]);
    }
    expect(evalSchema.required).not.toContain("addressConfirmed");
  });

  it("addressConfirmed가 없는 옛 기록도 읽는다", () => {
    expect(VisitLogFields.safeParse(sample).success).toBe(true);
    expect(VisitLogFields.safeParse({ ...sample, addressConfirmed: false }).success).toBe(true);
    expect(VisitLogFields.safeParse({ ...sample, addressConfirmed: "NO" }).success).toBe(false);
  });

  it("빈 값은 빼지 않고 null로 보낸다", () => {
    expect(VisitLogFields.safeParse(without(sample, "memo")).success).toBe(false);
  });

  it("메모는 300자까지다", () => {
    expect(VisitLogFields.safeParse({ ...sample, memo: "가".repeat(301) }).success).toBe(false);
  });
});

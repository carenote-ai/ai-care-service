import type { ExtractedVisitLogFields } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { buildExtractionView, requiredMissing } from "./view.js";

const base: ExtractedVisitLogFields = {
  recipientCode: "TEST-S01",
  recipientName: "홍○○",
  careWorkerName: "김○○",
  visitDate: "2026-12-09",
  startTime: "10:05",
  endTime: "10:40",
  serviceType: "VISIT",
  health: "GOOD",
  mealStatus: "CONFIRMED",
  mealCount: 2,
  medication: "TAKEN",
  emotion: "STABLE",
  specialNote: "NONE",
  memo: null,
  temperatureC: null,
  systolicBp: null,
  diastolicBp: null,
  fallRiskEnv: null,
  fireHeating: null,
  cameraStatus: null,
  callResult: null,
  missedCallCount: null,
  voiceAbnormality: null,
};

describe("requiredMissing", () => {
  it("모두 채워져 있으면 비어 있는 필수 항목이 없다", () => {
    expect(requiredMissing(base)).toEqual([]);
  });
  it("식사 확인이면 끼니 수, 이상·특이사항 있음이면 메모가 필요하다", () => {
    expect(requiredMissing({ ...base, mealCount: null })).toEqual(["mealCount"]);
    expect(requiredMissing({ ...base, health: "ABNORMAL" })).toEqual(["memo"]);
    expect(requiredMissing({ ...base, specialNote: "PRESENT" })).toEqual(["memo"]);
  });
  it("전화 미수신이면 건강·식사·복약·정서를 비워 둘 수 있고 미수신 횟수가 필요하다", () => {
    const phone = { ...base, serviceType: "PHONE" as const, health: null, mealStatus: null, mealCount: null, medication: null, emotion: null };
    expect(requiredMissing({ ...phone, callResult: "MISSED" })).toEqual(["missedCallCount"]);
    expect(requiredMissing({ ...phone, callResult: "MISSED", missedCallCount: 2 })).toEqual([]);
    expect(requiredMissing({ ...phone, callResult: null })).toContain("callResult");
  });
});

describe("buildExtractionView", () => {
  it("fields가 없으면 null", () => {
    expect(buildExtractionView({ fields: null, review: null })).toBeNull();
  });
  it("누락·확인 필요 건수와 막는 항목을 센다", () => {
    const view = buildExtractionView({
      fields: { ...base, endTime: null, health: null },
      review: { missing: ["endTime", "health"], ambiguous: [{ field: "mealStatus", evidence: "대충 드신 듯" }], isRecipientCodeMismatch: false },
    })!;
    expect(view.missingCount).toBe(2);
    expect(view.ambiguousCount).toBe(1);
    expect(view.canConfirm).toBe(false);
    expect(view.blockingLabels).toEqual(["종료 시각", "건강 컨디션"]);
    expect(view.rows.find((r) => r.field === "mealStatus")?.evidence).toBe("대충 드신 듯");
    expect(view.rows.find((r) => r.field === "health")?.value).toBeNull();
  });
  it("선택지는 화면 이름으로, 방문에 맞지 않는 항목은 숨긴다", () => {
    const view = buildExtractionView({ fields: base, review: { missing: [], ambiguous: [], isRecipientCodeMismatch: true } })!;
    expect(view.rows.find((r) => r.field === "health")?.value).toBe("양호");
    expect(view.rows.find((r) => r.field === "callResult")).toBeUndefined();
    expect(view.isRecipientCodeMismatch).toBe(true);
    expect(view.canConfirm).toBe(true);
  });
});

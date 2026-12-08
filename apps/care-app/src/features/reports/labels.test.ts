import { describe, expect, it } from "vitest";
import { anomalyCardLines, anomalyReasonLines } from "./labels.js";

describe("이상 소견 줄", () => {
  it("위쪽 띠는 코드별로 묶어 건수를 붙이고, AI 생성 실패는 건수 없이 둔다", () => {
    const reasons = [
      ...Array.from({ length: 7 }, () => ({ code: "INCIDENT_TODAY" as const, text: "…" })),
      { code: "MEDICATION_MISSED" as const, text: null },
      { code: "AI_GENERATION_FAILED" as const, text: "…" },
    ];
    expect(anomalyReasonLines(reasons)).toEqual(["당일 사건 7건", "복약 누락 1건", "AI 생성 실패"]);
  });

  it("이상 징후 카드는 같은 코드의 같은 문장(옛 보고서)을 한 줄로 묶는다", () => {
    const old = { code: "INCIDENT_TODAY" as const, at: null, refType: "INCIDENT" as const, refId: null, text: "당일 사건이 있었습니다." };
    expect(anomalyCardLines([old, old, old, { ...old, code: "SPECIAL_NOTE", refType: "VISIT_LOG", text: "" }])).toEqual(["당일 사건이 있었습니다. (3건)", "특이사항 있음"]);
    expect(anomalyCardLines([{ ...old, text: "14:57 낙상 의심 · 119 신고됨 · 담당자 무응답으로 자동 신고" }, { ...old, text: "16:00 낙상 의심 · 진행 중 · 조치 전" }])).toHaveLength(2);
  });
});

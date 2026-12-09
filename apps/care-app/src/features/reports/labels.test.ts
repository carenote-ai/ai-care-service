import { describe, expect, it } from "vitest";
import { activityText, anomalyCardLines, anomalyReasonLines } from "./labels.js";

describe("이상 소견 줄", () => {
  it("위쪽 띠는 코드별로 묶어 건수를 붙이고, AI 생성 실패는 건수 없이 둔다", () => {
    const reasons = [
      ...Array.from({ length: 7 }, () => ({ code: "INCIDENT_TODAY" as const, text: "…" })),
      { code: "MEDICATION_MISSED" as const, text: null },
      { code: "AI_GENERATION_FAILED" as const, text: "…" },
    ];
    expect(anomalyReasonLines(reasons)).toEqual(["당일 사건 7건", "복약 누락 1건", "AI 생성 실패"]);
  });

  it("이상 징후 카드는 옛 보고서의 사건 문장만 한 줄로 묶는다", () => {
    const old = { code: "INCIDENT_TODAY" as const, at: null, refType: "INCIDENT" as const, refId: null, text: "당일 사건이 있었습니다." };
    const sevenOld = Array.from({ length: 7 }, () => old);
    expect(anomalyCardLines([...sevenOld, { ...old, code: "SPECIAL_NOTE", refType: "VISIT_LOG", text: "" }])).toEqual(["당일 사건이 있었습니다. (7건)", "특이사항 있음"]);
  });

  it("새 사건 줄은 같은 분·같은 상태·처리라 문장이 같아도 사건마다 따로 보인다", () => {
    const line = { code: "INCIDENT_TODAY" as const, at: null, refType: "INCIDENT" as const, refId: null, text: "14:57 낙상 의심 · 119 신고됨 · 담당자 무응답으로 자동 신고" };
    expect(anomalyCardLines([line, { ...line, refId: "b" }])).toEqual([line.text, line.text]);
  });
});

describe("종합 상태 활동 칸", () => {
  it("NO_RECORD와 null은 '기록 없음'으로 보인다", () => {
    expect(activityText("NO_RECORD")).toBe("기록 없음");
    expect(activityText(null)).toBe("기록 없음");
  });

  it("NORMAL은 '평소와 같음'으로 보인다", () => {
    expect(activityText("NORMAL")).toBe("평소와 같음");
  });

  it("목록에 없는 값은 영어 코드를 보이지 않고 '확인 필요'로 보인다", () => {
    expect(activityText("SOMETHING_NEW")).toBe("확인 필요");
  });
});

import type { TestAnalysisOutcome } from "@ai-care/contracts";

// 정탐률·오탐률 (명세 03 F-DET-09 3번). 정탐률 = 낙상 영상 중 낙상으로 본 비율, 오탐률 = 일상 동작 영상 중 낙상으로 본 비율.
// 해당하는 영상이 하나도 없으면 계산할 수 없어 null입니다(0%로 보이지 않게 함).

export interface Rates {
  counts: Record<TestAnalysisOutcome, number>;
  /** TP ÷ (TP + FN). 낙상 영상이 없으면 null */
  truePositiveRate: number | null;
  /** FP ÷ (FP + TN). 일상 동작 영상이 없으면 null */
  falsePositiveRate: number | null;
}

export function ratesOf(outcomes: readonly TestAnalysisOutcome[]): Rates {
  const counts: Record<TestAnalysisOutcome, number> = { TRUE_POSITIVE: 0, FALSE_POSITIVE: 0, FALSE_NEGATIVE: 0, TRUE_NEGATIVE: 0 };
  for (const outcome of outcomes) counts[outcome] += 1;
  const falls = counts.TRUE_POSITIVE + counts.FALSE_NEGATIVE;
  const dailies = counts.FALSE_POSITIVE + counts.TRUE_NEGATIVE;
  return {
    counts,
    truePositiveRate: falls === 0 ? null : counts.TRUE_POSITIVE / falls,
    falsePositiveRate: dailies === 0 ? null : counts.FALSE_POSITIVE / dailies,
  };
}

/** 비율을 소수 첫째 자리 퍼센트로. 계산할 수 없으면 "계산 불가" */
export function percentText(rate: number | null): string {
  return rate === null ? "계산 불가" : `${(rate * 100).toFixed(1)}%`;
}

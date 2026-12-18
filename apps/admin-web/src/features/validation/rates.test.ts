import { describe, expect, it } from "vitest";
import { percentText, ratesOf } from "./rates.js";

describe("정탐률·오탐률", () => {
  it("낙상 영상 중 낙상으로 본 비율이 정탐률, 일상 영상 중 낙상으로 본 비율이 오탐률이다", () => {
    const rates = ratesOf(["TRUE_POSITIVE", "TRUE_POSITIVE", "TRUE_POSITIVE", "FALSE_NEGATIVE", "FALSE_POSITIVE", "TRUE_NEGATIVE", "TRUE_NEGATIVE", "TRUE_NEGATIVE"]);
    expect(rates.truePositiveRate).toBe(0.75);
    expect(rates.falsePositiveRate).toBe(0.25);
    expect(rates.counts).toEqual({ TRUE_POSITIVE: 3, FALSE_NEGATIVE: 1, FALSE_POSITIVE: 1, TRUE_NEGATIVE: 3 });
  });

  it("해당 영상이 없으면 계산하지 않는다(0%로 보이지 않음)", () => {
    expect(ratesOf([]).truePositiveRate).toBeNull();
    expect(ratesOf(["TRUE_POSITIVE"]).falsePositiveRate).toBeNull();
    expect(ratesOf(["TRUE_NEGATIVE"]).truePositiveRate).toBeNull();
  });

  it("퍼센트는 소수 첫째 자리까지 쓰고 계산할 수 없으면 그렇게 적는다", () => {
    expect(percentText(2 / 3)).toBe("66.7%");
    expect(percentText(0)).toBe("0.0%");
    expect(percentText(null)).toBe("계산 불가");
  });
});

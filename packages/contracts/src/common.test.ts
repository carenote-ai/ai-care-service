import { describe, expect, it } from "vitest";
import { compareAppVersion, parseAppVersion } from "./common.js";

describe("앱 버전 (부록 B 257번)", () => {
  it("주.부.수 숫자 세 개만 읽는다", () => {
    expect(parseAppVersion("1.2.0")).toEqual([1, 2, 0]);
    for (const value of ["1.2", "1.2.0-beta", "v1.2.0", "01.2.0", "", null, undefined]) expect(parseAppVersion(value), String(value)).toBeNull();
  });

  it("앞자리부터 숫자로 견준다", () => {
    const v = (s: string) => parseAppVersion(s) as [number, number, number];
    expect(compareAppVersion(v("1.10.0"), v("1.9.0"))).toBeGreaterThan(0);
    expect(compareAppVersion(v("1.2.3"), v("1.2.3"))).toBe(0);
    expect(compareAppVersion(v("0.9.9"), v("1.0.0"))).toBeLessThan(0);
  });
});

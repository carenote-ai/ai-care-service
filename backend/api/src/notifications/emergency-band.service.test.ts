import { describe, expect, it } from "vitest";
import { maskName } from "./emergency-band.service.js";

describe("긴급 띠의 가린 이름", () => {
  it("세 글자는 가운데만 가린다", () => {
    expect(maskName("김순자")).toBe("김○자");
  });
  it("네 글자 이상은 첫 글자와 마지막 글자만 둔다", () => {
    expect(maskName("남궁민수")).toBe("남○○수");
    expect(maskName("가상대상자01")).toBe("가○○○○○1");
  });
  it("두 글자는 끝 글자를 가리고, 한 글자와 빈 이름은 모두 가린다", () => {
    expect(maskName("김순")).toBe("김○");
    expect(maskName("김")).toBe("○");
    expect(maskName("")).toBe("○");
  });
  it("앞뒤 공백은 버린다", () => {
    expect(maskName(" 김순자 ")).toBe("김○자");
  });
});

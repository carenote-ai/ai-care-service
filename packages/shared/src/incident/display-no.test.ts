import { describe, expect, it } from "vitest";
import { DISPLAY_NO_KIND, formatDisplayNo, parseDisplaySeq } from "./display-no.js";
import { kstDateKey, kstTimeLabel } from "./kst.js";

describe("사건 표시 번호 (F-INC-01 7번, G-114)", () => {
  it("형식은 {종류}-{한국 시간 YYYYMMDD}-{순번 4자리}이다", () => {
    expect(formatDisplayNo("FALL", "20261124", 7)).toBe("FALL-20261124-0007");
    expect(formatDisplayNo("LYING_LONG", "20261124", 12)).toBe("LYING-20261124-0012");
    expect(formatDisplayNo("HELP_REQUEST", "20261124", 1)).toBe("HELP-20261124-0001");
  });

  it("종류 이름은 낙상 FALL, 누움 LYING, 도움 요청 HELP다", () => {
    expect(DISPLAY_NO_KIND).toEqual({ FALL: "FALL", LYING_LONG: "LYING", HELP_REQUEST: "HELP" });
  });

  it("날짜는 한국 시간으로 자른다 (UTC 15시는 한국 다음 날 0시)", () => {
    expect(kstDateKey(new Date("2026-12-07T14:59:59Z"))).toBe("20261207");
    expect(kstDateKey(new Date("2026-12-07T15:00:00Z"))).toBe("20261208");
    expect(kstTimeLabel(new Date("2026-12-07T15:05:00Z"))).toBe("00:05");
  });

  it("순번을 읽고, 형식이 다른 번호는 무시한다", () => {
    expect(parseDisplaySeq("FALL-20261124-0007")).toBe(7);
    expect(parseDisplaySeq("HELP-20261124-10000")).toBe(10000);
    expect(parseDisplaySeq("FALL-20261124-abcd1234")).toBeNull();
  });

  it("순번이 0 이하이면 던진다", () => {
    expect(() => formatDisplayNo("FALL", "20261124", 0)).toThrow();
  });
});

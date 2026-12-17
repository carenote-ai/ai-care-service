import { describe, expect, it } from "vitest";
import { AgencyCreateRequest, AgencyUpdateRequest } from "./index.js";

const agency = { sido: "서울특별시", sigungu: "가상구", name: "가상기관", reportEmail: "report@example.test", phone: "02-000-0000" };

describe("기관 등록·수정 본문", () => {
  it("등록은 모든 항목이 필요하고 앞뒤 공백을 뗀다", () => {
    expect(AgencyCreateRequest.parse({ ...agency, name: " 가상기관 ", reportEmail: " report@example.test " })).toEqual(agency);
    for (const key of Object.keys(agency)) {
      expect(AgencyCreateRequest.safeParse({ ...agency, [key]: undefined }).success).toBe(false);
      expect(AgencyCreateRequest.safeParse({ ...agency, [key]: "  " }).success).toBe(false);
    }
    expect(AgencyCreateRequest.safeParse({ ...agency, reportEmail: "not-email" }).success).toBe(false);
  });

  it("수정은 바꿀 항목을 하나 이상 받는다", () => {
    expect(AgencyUpdateRequest.parse({ phone: "02-111-1111" })).toEqual({ phone: "02-111-1111" });
    expect(AgencyUpdateRequest.safeParse({}).success).toBe(false);
    expect(AgencyUpdateRequest.safeParse({ name: null }).success).toBe(false);
  });
});

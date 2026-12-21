// 이슈 #1039: 보고서 조회의 "전달 결과" 칸은 승인만 된 보고서를 "전달 전"으로 단정하지 않습니다.
import { describe, expect, it } from "vitest";
import { REPORT_DELIVERY_LABEL } from "./labels";

describe("REPORT_DELIVERY_LABEL", () => {
  it("승인됐지만 아직 전달이 끝나지 않은 보고서는 '전달 전'이 아니라 '전달 중'이다", () => {
    expect(REPORT_DELIVERY_LABEL.APPROVED).toBe("전달 중");
    expect(REPORT_DELIVERY_LABEL.DELIVERED).toBe("전달 완료");
    expect(REPORT_DELIVERY_LABEL.DELIVERY_FAILED).toBe("전달 실패");
  });
});

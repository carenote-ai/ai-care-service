import { describe, expect, it } from "vitest";
import { DailyReportContent, IncidentReportContent } from "../data/report.js";
import { REPORT_SENSITIVE_SECTIONS, ReportSensitiveView } from "../reports/index.js";
import { VISIT_LOG_ADMIN_FIELD_NAMES, VISIT_LOG_SENSITIVE_FIELD_NAMES, VisitLogSensitiveView } from "../visit-log/list.js";
import { AdminSensitiveViewDetail, SENSITIVE_VIEW_REASON_MAX, SensitiveViewRequest } from "./index.js";

// 관리자 민감 항목 펼치기 형식 (이슈 #154).

const ID = "00000000-0000-4000-8000-000000000001";

describe("펼치기 요청", () => {
  it("사유가 없거나 비었거나 공백뿐이면 거절한다", () => {
    for (const body of [{}, { reason: "" }, { reason: "   " }, { reason: "\n\t" }]) {
      expect(SensitiveViewRequest.safeParse(body).success).toBe(false);
    }
  });
  it("사유는 앞뒤 공백을 지워 받고, 최대 글자 수를 넘으면 거절한다", () => {
    expect(SensitiveViewRequest.parse({ reason: "  민원 확인  " })).toEqual({ reason: "민원 확인" });
    expect(SensitiveViewRequest.safeParse({ reason: "가".repeat(SENSITIVE_VIEW_REASON_MAX) }).success).toBe(true);
    expect(SensitiveViewRequest.safeParse({ reason: "가".repeat(SENSITIVE_VIEW_REASON_MAX + 1) }).success).toBe(false);
  });
  it("모르는 필드는 거절한다", () => {
    expect(SensitiveViewRequest.safeParse({ reason: "확인", items: ["memo"] }).success).toBe(false);
  });
});

describe("펼치기 감사 로그 detail", () => {
  it("via·사유·항목 이름만 받고 펼친 값은 받지 않는다", () => {
    expect(AdminSensitiveViewDetail.safeParse({ via: "SENSITIVE_VIEW", reason: "확인", items: ["memo"], visitLogId: ID }).success).toBe(true);
    expect(AdminSensitiveViewDetail.safeParse({ via: "SENSITIVE_VIEW", reason: "확인", items: ["memo"], memo: "원문" }).success).toBe(false);
    expect(AdminSensitiveViewDetail.safeParse({ via: "SENSITIVE_VIEW", reason: "확인", items: [] }).success).toBe(false);
  });
});

describe("보고서 펼치기 응답", () => {
  it("펼치는 구성은 본문에 있는 구성이고 보호자용 문장·머리말·인적사항은 없다", () => {
    for (const name of REPORT_SENSITIVE_SECTIONS.DAILY) expect(Object.keys(DailyReportContent.shape)).toContain(name);
    for (const name of REPORT_SENSITIVE_SECTIONS.INCIDENT) expect(Object.keys(IncidentReportContent.shape)).toContain(name);
    const all: readonly string[] = [...REPORT_SENSITIVE_SECTIONS.DAILY, ...REPORT_SENSITIVE_SECTIONS.INCIDENT];
    for (const name of ["guardian", "header", "recipient", "environment", "agency"]) expect(all).not.toContain(name);
  });
  it("종류마다 그 종류의 구성만 받고, 생성 중이면 sections가 null이다", () => {
    const daily = ReportSensitiveView.parse({ reportId: ID, type: "DAILY", revision: 1, sections: null, isMasked: false });
    expect(daily.sections).toBeNull();
    expect(ReportSensitiveView.safeParse({ reportId: ID, type: "INCIDENT", revision: 1, sections: null, isMasked: true }).success).toBe(false);
    expect(ReportSensitiveView.safeParse({ reportId: ID, type: "OTHER", revision: 1, sections: null, isMasked: false }).success).toBe(false);
  });
});

describe("안부확인 펼치기 응답", () => {
  it("펼치는 칸은 메모·체온·혈압뿐이고 관리자 허용 목록과 겹치지 않는다", () => {
    expect([...VISIT_LOG_SENSITIVE_FIELD_NAMES].sort()).toEqual(["diastolicBp", "memo", "systolicBp", "temperatureC"]);
    for (const name of VISIT_LOG_SENSITIVE_FIELD_NAMES) expect(VISIT_LOG_ADMIN_FIELD_NAMES as readonly string[]).not.toContain(name);
    expect(Object.keys(VisitLogSensitiveView.shape.fields.shape).sort()).toEqual([...VISIT_LOG_SENSITIVE_FIELD_NAMES].sort());
  });
  it("가린 칸 값을 받는다", () => {
    const view = { visitLogId: ID, recipientId: ID, fields: { memo: "가상 메모", temperatureC: 36.5, systolicBp: 120, diastolicBp: 80 }, isMasked: false };
    expect(VisitLogSensitiveView.parse(view).fields.memo).toBe("가상 메모");
  });
});

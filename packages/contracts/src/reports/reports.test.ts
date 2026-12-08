import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ReportApprovalResponse, ReportDetail, ReportListItem, ReportListQuery } from "./index.js";

const at = "2026-12-08T14:32:44+09:00";

const line = () => ({
  id: randomUUID(),
  type: "DAILY",
  status: "PENDING_REVIEW",
  reportDate: "2026-12-01",
  incidentId: null,
  recipient: { id: randomUUID(), name: "가상대상자" },
  isTest: true,
  hasAnomaly: false,
  isAiGenerationFailed: false,
  isInputChanged: false,
  createdAt: at,
  approvedAt: null,
});

describe("보고서 목록 쿼리 (F-RPT-04)", () => {
  it("커서·limit 기본값과 상태·종류 필터를 읽는다", () => {
    expect(ReportListQuery.parse({})).toEqual({ limit: 20 });
    expect(ReportListQuery.parse({ status: "PENDING_REVIEW", type: "DAILY", limit: "50", isTest: "false" })).toEqual({
      status: "PENDING_REVIEW",
      type: "DAILY",
      limit: 50,
      isTest: false,
    });
  });

  it("모르는 상태와 100을 넘는 limit은 받지 않는다", () => {
    expect(ReportListQuery.safeParse({ status: "DONE" }).success).toBe(false);
    expect(ReportListQuery.safeParse({ limit: "101" }).success).toBe(false);
  });
});

describe("보고서 목록 줄·상세·승인 응답", () => {
  it("목록 줄은 본문 없이 표시 값만 갖는다", () => {
    expect(ReportListItem.parse(line())).not.toHaveProperty("content");
    expect(ReportListItem.safeParse({ ...line(), reportDate: null, incidentId: randomUUID(), type: "INCIDENT" }).success).toBe(true);
    expect(ReportListItem.safeParse({ ...line(), createdAt: "2026-12-08 14:32:44" }).success).toBe(false);
  });

  it("상세는 생성 중이면 본문이 `null`이다", () => {
    const base = { ...line(), status: "GENERATING", revision: 1, version: 1, content: null, anomalyReasons: [], modelName: null };
    expect(ReportDetail.parse(base).content).toBeNull();
    expect(ReportDetail.safeParse({ ...base, anomalyReasons: [{ code: "NOT_A_CODE", text: null }] }).success).toBe(false);
    expect(ReportDetail.safeParse({ ...base, anomalyReasons: [{ code: "MEAL_SKIPPED", text: "식사를 거름" }] }).success).toBe(true);
  });

  it("승인 응답은 `APPROVED`만 받는다", () => {
    const data = { id: randomUUID(), status: "APPROVED", approvedAt: at, approvedBy: randomUUID() };
    expect(ReportApprovalResponse.parse(data)).toEqual(data);
    expect(ReportApprovalResponse.safeParse({ ...data, status: "PENDING_REVIEW" }).success).toBe(false);
  });
});

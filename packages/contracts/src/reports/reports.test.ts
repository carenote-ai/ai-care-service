import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  INCIDENT_SUPPLEMENT_TEXT_MAX,
  ReportApprovalResponse,
  ReportBulkApprovalRequest,
  ReportDetail,
  ReportEditRequest,
  ReportRegenerationRequest,
  ReportRejectionRequest,
  ReportListItem,
  ReportListQuery,
} from "./index.js";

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
      status: ["PENDING_REVIEW"],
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

describe("보고서 수정·일괄 승인 요청", () => {
  it("상태는 쉼표로 여러 값을 받는다", () => {
    expect(ReportListQuery.parse({ status: "APPROVED,DELIVERED" }).status).toEqual(["APPROVED", "DELIVERED"]);
    expect(ReportListQuery.safeParse({ status: "APPROVED,DONE" }).success).toBe(false);
  });

  it("수정은 버전과 바꿀 자리가 있어야 하고 그 밖의 칸은 받지 않는다", () => {
    const change = { path: "summaryLine.text", text: "고친 문장" };
    expect(ReportEditRequest.safeParse({ version: 1, changes: [change] }).success).toBe(true);
    expect(ReportEditRequest.safeParse({ version: 1, changes: [] }).success).toBe(false);
    expect(ReportEditRequest.safeParse({ version: 1, changes: [change], content: {} }).success).toBe(false);
    expect(ReportEditRequest.safeParse({ version: 1, changes: [{ path: "summaryLine.text", text: "  " }] }).success).toBe(false);
  });

  it("일괄 승인은 중복 없는 ID 1~100개", () => {
    const id = randomUUID();
    expect(ReportBulkApprovalRequest.safeParse({ reportIds: [id] }).success).toBe(true);
    expect(ReportBulkApprovalRequest.safeParse({ reportIds: [id, id] }).success).toBe(false);
    expect(ReportBulkApprovalRequest.safeParse({ reportIds: [] }).success).toBe(false);
  });

  it("반려 사유는 500자까지이고 빈 값은 서버가 422로 거절하므로 형식은 통과한다", () => {
    expect(ReportRejectionRequest.safeParse({}).success).toBe(true);
    expect(ReportRejectionRequest.safeParse({ reason: "가".repeat(500) }).success).toBe(true);
    expect(ReportRejectionRequest.safeParse({ reason: "가".repeat(501) }).success).toBe(false);
  });

  it("보완 완료 본문은 비어 있거나 사건 보고서의 입력 칸 4개(모두 선택)만 받는다", () => {
    expect(ReportRegenerationRequest.safeParse({}).success).toBe(true);
    expect(ReportRegenerationRequest.safeParse({ supplement: {} }).success).toBe(true);
    const supplement = { cause: "미끄러짐", hospital: "○○병원", guardianContactResult: "통화함", plan: "매트 설치" };
    expect(ReportRegenerationRequest.parse({ supplement: { ...supplement, cause: "  미끄러짐  " } })).toEqual({ supplement });
    expect(ReportRegenerationRequest.safeParse({ supplement: { cause: "   " } }).success).toBe(false);
    expect(ReportRegenerationRequest.safeParse({ supplement: { cause: "가".repeat(INCIDENT_SUPPLEMENT_TEXT_MAX + 1) } }).success).toBe(false);
    expect(ReportRegenerationRequest.safeParse({ supplement: { why: "x" } }).success).toBe(false);
    expect(ReportRegenerationRequest.safeParse({ reason: "x" }).success).toBe(false);
  });
});

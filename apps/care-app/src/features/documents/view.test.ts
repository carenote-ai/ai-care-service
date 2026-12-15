import type { ExtractedVisitLogFields } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { ApiError } from "../../api/index.js";
import { buildExtractionView, fileSizeText, requiredMissing, uploadProblemOf } from "./view.js";

const base: ExtractedVisitLogFields = {
  recipientCode: "TEST-S01",
  recipientName: "홍○○",
  careWorkerName: "김○○",
  visitDate: "2026-12-09",
  startTime: "10:05",
  endTime: "10:40",
  serviceType: "VISIT",
  health: "GOOD",
  mealStatus: "CONFIRMED",
  mealCount: 2,
  medication: "TAKEN",
  emotion: "STABLE",
  specialNote: "NONE",
  memo: null,
  temperatureC: null,
  systolicBp: null,
  diastolicBp: null,
  fallRiskEnv: null,
  fireHeating: null,
  cameraStatus: null,
  callResult: null,
  missedCallCount: null,
  voiceAbnormality: null,
};

describe("requiredMissing", () => {
  it("모두 채워져 있으면 비어 있는 필수 항목이 없다", () => {
    expect(requiredMissing(base)).toEqual([]);
  });
  it("식사 확인이면 끼니 수, 이상·특이사항 있음이면 메모가 필요하다", () => {
    expect(requiredMissing({ ...base, mealCount: null })).toEqual(["mealCount"]);
    expect(requiredMissing({ ...base, health: "ABNORMAL" })).toEqual(["memo"]);
    expect(requiredMissing({ ...base, specialNote: "PRESENT" })).toEqual(["memo"]);
  });
  it("전화 미수신이면 건강·식사·복약·정서를 비워 둘 수 있고 미수신 횟수가 필요하다", () => {
    const phone = { ...base, serviceType: "PHONE" as const, health: null, mealStatus: null, mealCount: null, medication: null, emotion: null };
    expect(requiredMissing({ ...phone, callResult: "MISSED" })).toEqual(["missedCallCount"]);
    expect(requiredMissing({ ...phone, callResult: "MISSED", missedCallCount: 2 })).toEqual([]);
    expect(requiredMissing({ ...phone, callResult: null })).toContain("callResult");
  });
});

describe("buildExtractionView", () => {
  it("fields가 없으면 null", () => {
    expect(buildExtractionView({ fields: null, review: null })).toBeNull();
  });
  it("누락·확인 필요 건수와 막는 항목을 센다", () => {
    const view = buildExtractionView({
      fields: { ...base, endTime: null, health: null },
      review: { missing: ["endTime", "health"], ambiguous: [{ field: "mealStatus", evidence: "대충 드신 듯" }], isRecipientCodeMismatch: false },
    })!;
    expect(view.missingCount).toBe(2);
    expect(view.ambiguousCount).toBe(1);
    expect(view.canConfirm).toBe(false);
    expect(view.blockingLabels).toEqual(["종료 시각", "건강 컨디션"]);
    expect(view.rows.find((r) => r.field === "mealStatus")?.evidence).toBe("대충 드신 듯");
    expect(view.rows.find((r) => r.field === "health")?.value).toBeNull();
  });
  it("선택지는 화면 이름으로, 방문에 맞지 않는 항목은 숨긴다", () => {
    const view = buildExtractionView({ fields: base, review: { missing: [], ambiguous: [], isRecipientCodeMismatch: true } })!;
    expect(view.rows.find((r) => r.field === "health")?.value).toBe("양호");
    expect(view.rows.find((r) => r.field === "callResult")).toBeUndefined();
    expect(view.isRecipientCodeMismatch).toBe(true);
    expect(view.canConfirm).toBe(true);
  });
});

describe("uploadProblemOf: CW-030 오류 네 가지(이슈 655)", () => {
  const rejected = (code: string, reason?: string) => new ApiError(code, "서버 문구", 400, reason ? { reason } : null, null);

  it("서버의 사유 코드로 제목·해결 안내를 고르고, 스캔본만 직접 입력을 함께 보인다", () => {
    expect(uploadProblemOf(rejected("DOCUMENT_TYPE_NOT_ALLOWED", "TOO_LARGE"))).toEqual({ title: "5MB·10쪽 이하의 PDF만 올릴 수 있습니다", fix: "날짜별로 나눠 올려 주세요.", manual: false });
    expect(uploadProblemOf(rejected("DOCUMENT_TYPE_NOT_ALLOWED", "TOO_MANY_PAGES")).title).toBe("5MB·10쪽 이하의 PDF만 올릴 수 있습니다");
    expect(uploadProblemOf(rejected("DOCUMENT_TYPE_NOT_ALLOWED", "ENCRYPTED"))).toEqual({ title: "암호가 걸린 PDF입니다", fix: "암호를 푼 파일로 다시 올려 주세요.", manual: false });
    expect(uploadProblemOf(rejected("DOCUMENT_TYPE_NOT_ALLOWED", "NOT_PDF")).title).toBe("올릴 수 없는 파일입니다");
    expect(uploadProblemOf(rejected("DOCUMENT_NO_TEXT"))).toEqual({ title: "글자를 읽을 수 없는 PDF입니다", fix: "스캔본은 지원하지 않습니다. 직접 입력해 주세요.", manual: true });
  });

  it("그 밖의 서버 오류는 서버 문구를, 네트워크 오류는 다시 시도 안내를 보인다", () => {
    expect(uploadProblemOf(rejected("AUTH_ROLE_FORBIDDEN"))).toEqual({ title: "업로드하지 못했습니다", fix: "서버 문구", manual: false });
    expect(uploadProblemOf(new TypeError("x"))).toEqual({ title: "업로드하지 못했습니다", fix: "네트워크를 확인하고 다시 시도해 주세요.", manual: false, retry: true });
  });

  it("파일 크기 글자", () => {
    expect(fileSizeText(1.2 * 1024 * 1024)).toBe("1.2MB");
    expect(fileSizeText(300 * 1024)).toBe("300KB");
    expect(fileSizeText(10)).toBe("1KB");
  });
});

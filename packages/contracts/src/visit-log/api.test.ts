import { describe, expect, it } from "vitest";
import { without } from "../test-helpers.js";
import { VisitLogConfirmationResponse } from "../documents/index.js";
import {
  VisitLogConfirmationRequest,
  VisitLogCreateRequest,
  VisitLogDetail,
  VisitLogInput,
  VisitLogSaveResponse,
  VisitLogUpdateRequest,
} from "./api.js";
import { VISIT_LOG_SCHEMA_VERSION, VisitLogFields } from "./fields.js";
import { applyVisitLogDefaults, findVisitLogProblems, isVisitDateInRange, type VisitLogRuleInput } from "./rules.js";
import { buildVisitLogSchemaResponse } from "./schema-response.js";

const RID = "00000000-0000-4000-8000-000000000001";

/** 06장 3-6의 예시 본문 (값은 가상). */
const visit = {
  recipientId: RID,
  schemaVersion: VISIT_LOG_SCHEMA_VERSION,
  visitDate: "2026-12-01",
  startTime: "10:05",
  endTime: "10:40",
  serviceType: "VISIT",
  health: "GOOD",
  mealStatus: "CONFIRMED",
  mealCount: 2,
  medication: "TAKEN",
  emotion: "STABLE",
  specialNote: "NONE",
  memo: "아침과 점심을 드셨고 약도 드신 것을 약통으로 확인함.",
  temperatureC: 36.4,
  systolicBp: 124,
  diastolicBp: 78,
  fallRiskEnv: "OK",
  fireHeating: "OK",
  cameraStatus: "OK",
  callResult: null,
  missedCallCount: null,
  voiceAbnormality: null,
  addressConfirmed: null,
  duplicateResolution: null,
} as const;

const missedCall: VisitLogRuleInput = {
  visitDate: "2026-12-02",
  startTime: "09:00",
  endTime: "09:05",
  serviceType: "PHONE",
  health: null,
  mealStatus: null,
  mealCount: null,
  medication: null,
  emotion: null,
  specialNote: "NONE",
  memo: null,
  callResult: "MISSED",
  missedCallCount: 3,
  voiceAbnormality: null,
};

const problemsOf = (input: VisitLogRuleInput) => findVisitLogProblems(input).map((p) => `${p.field}:${p.reason}`);

describe("안부확인 요청 형식 (06장 3-6)", () => {
  it("명세 예시 본문을 받는다", () => {
    expect(VisitLogCreateRequest.safeParse(visit).success).toBe(true);
  });

  it("빈 값은 빼지 않고 null로 보낸다 (addressConfirmed는 옛 앱을 위해 빠져도 받는다)", () => {
    expect(VisitLogCreateRequest.safeParse(without(visit, "health")).success).toBe(false);
    expect(VisitLogCreateRequest.safeParse(without(visit, "duplicateResolution")).success).toBe(false);
    expect(VisitLogCreateRequest.safeParse(without(visit, "addressConfirmed")).success).toBe(true);
  });

  it("duplicateResolution은 세 값과 null만 받는다", () => {
    for (const value of ["KEEP_EXISTING", "REPLACE", "KEEP_BOTH", null]) {
      expect(VisitLogCreateRequest.safeParse({ ...visit, duplicateResolution: value }).success, String(value)).toBe(true);
    }
    expect(VisitLogCreateRequest.safeParse({ ...visit, duplicateResolution: "DELETE" }).success).toBe(false);
  });

  it("시각은 HH:mm, 메모는 300자까지다", () => {
    expect(VisitLogCreateRequest.safeParse({ ...visit, startTime: "10시" }).success).toBe(false);
    expect(VisitLogCreateRequest.safeParse({ ...visit, memo: "가".repeat(301) }).success).toBe(false);
  });

  it("입력 항목은 정의에서 PDF 전용 칸만 뺀 것이다 (정의에 필드를 더하면 함께 나타남)", () => {
    const fromDefinition = Object.keys(VisitLogFields.shape).filter((k) => !["recipientCode", "recipientName", "careWorkerName"].includes(k));
    expect(Object.keys(VisitLogInput.shape).sort()).toEqual(fromDefinition.sort());
  });

  it("수정 본문은 바꿀 칸만 보낸다", () => {
    expect(VisitLogUpdateRequest.safeParse({ memo: "고침" }).success).toBe(true);
    expect(VisitLogUpdateRequest.safeParse({ health: "BAD" }).success).toBe(false);
  });

  it("확인 완료 본문은 duplicateResolution만 받는다", () => {
    expect(VisitLogConfirmationRequest.safeParse({ duplicateResolution: "REPLACE" }).success).toBe(true);
    expect(VisitLogConfirmationRequest.safeParse({ duplicateResolution: null }).success).toBe(true);
  });

  it("확인 완료 응답은 저장 응답과 같고 옛 칸(visitLogId·status·confirmedAt)을 그대로 둔다", () => {
    expect(VisitLogConfirmationResponse).toBe(VisitLogSaveResponse);
    expect(Object.keys(VisitLogSaveResponse.shape)).toEqual(expect.arrayContaining(["visitLogId", "status", "confirmedAt"]));
  });

  it("상세 응답은 myPermissions.canEdit을 싣는다", () => {
    expect(Object.keys(VisitLogDetail.shape.myPermissions.shape)).toEqual(["canEdit"]);
  });
});

describe("조건 규칙 (F-VLOG-01, 이슈 #114 할 일 2)", () => {
  it("빠짐없는 방문 기록은 통과한다", () => {
    expect(problemsOf(visit)).toEqual([]);
  });

  it("필수 항목이 비면 필드별 REQUIRED", () => {
    expect(problemsOf({ ...visit, startTime: null, specialNote: null, health: null })).toEqual(["startTime:REQUIRED", "specialNote:REQUIRED", "health:REQUIRED"]);
  });

  it("건강 이상·특이사항 있음이면 메모 필수", () => {
    expect(problemsOf({ ...visit, health: "ABNORMAL", memo: null })).toEqual(["memo:MEMO_REQUIRED"]);
    expect(problemsOf({ ...visit, specialNote: "PRESENT", memo: "" })).toEqual(["memo:MEMO_REQUIRED"]);
    expect(problemsOf({ ...visit, health: "ABNORMAL", memo: "어지럼증 호소" })).toEqual([]);
  });

  it("식사 확인이면 끼니 수 필수, 거르면 끼니 수 기본값 0", () => {
    expect(problemsOf({ ...visit, mealCount: null })).toEqual(["mealCount:REQUIRED"]);
    expect(applyVisitLogDefaults({ ...visit, mealStatus: "SKIPPED", mealCount: null }).mealCount).toBe(0);
    expect(applyVisitLogDefaults({ ...visit, mealStatus: "SKIPPED", mealCount: 1 }).mealCount).toBe(1);
  });

  it("전화면 수신 여부 필수, 미수신이면 미수신 횟수 필수", () => {
    const phone = { ...visit, serviceType: "PHONE", temperatureC: null, systolicBp: null, diastolicBp: null, fallRiskEnv: null, fireHeating: null, cameraStatus: null } as const;
    expect(problemsOf(phone)).toEqual(["callResult:REQUIRED"]);
    expect(problemsOf({ ...missedCall, missedCallCount: null })).toEqual(["missedCallCount:REQUIRED"]);
  });

  it("전화 미수신은 건강·식사·복약·정서 없이 통과한다", () => {
    expect(problemsOf(missedCall)).toEqual([]);
  });

  it("제공 형태에 맞지 않는 칸에 값이 있으면 NOT_FOR_SERVICE_TYPE", () => {
    expect(problemsOf({ ...visit, callResult: "ANSWERED" })).toEqual(["callResult:NOT_FOR_SERVICE_TYPE"]);
    expect(problemsOf({ ...missedCall, temperatureC: 36.5 })).toEqual(["temperatureC:NOT_FOR_SERVICE_TYPE"]);
  });

  it("방문일은 오늘부터 7일 전까지", () => {
    expect(isVisitDateInRange("2026-12-08", "2026-12-08", 7)).toBe(true);
    expect(isVisitDateInRange("2026-12-01", "2026-12-08", 7)).toBe(true);
    expect(isVisitDateInRange("2026-11-30", "2026-12-08", 7)).toBe(false);
    expect(isVisitDateInRange("2026-12-09", "2026-12-08", 7)).toBe(false);
  });

  it("소급 기간은 인자를 따른다(설정 visit_log.backdate_days)", () => {
    expect(isVisitDateInRange("2026-12-05", "2026-12-08", 3)).toBe(true);
    expect(isVisitDateInRange("2026-12-04", "2026-12-08", 3)).toBe(false);
    expect(isVisitDateInRange("2026-11-08", "2026-12-08", 30)).toBe(true);
    expect(buildVisitLogSchemaResponse(3).rules.backdateDays).toBe(3);
  });
});

describe("GET /visit-log-schema 응답 (F-VLOG-01 3번)", () => {
  const response = buildVisitLogSchemaResponse(7);

  it("정의 버전과 모든 입력 칸을 담는다", () => {
    expect(response.schemaVersion).toBe(VISIT_LOG_SCHEMA_VERSION);
    expect(response.fields.map((f) => f.name)).toEqual(Object.keys(VisitLogInput.shape));
    const properties = (response.jsonSchema as { properties: Record<string, unknown> }).properties;
    expect(Object.keys(properties)).toEqual(Object.keys(VisitLogInput.shape));
  });

  it("선택지·보일 조건·규칙 값을 정의에서 가져온다", () => {
    const byName = Object.fromEntries(response.fields.map((f) => [f.name, f]));
    expect(byName.health?.choices).toEqual(["GOOD", "CAUTION", "ABNORMAL"]);
    expect(byName.memo?.choices).toBeNull();
    expect(byName.temperatureC?.serviceType).toBe("VISIT");
    expect(byName.callResult?.serviceType).toBe("PHONE");
    expect(byName.visitDate?.isAlwaysRequired).toBe(true);
    expect(response.rules.memoMaxLength).toBe(300);
    expect(response.rules.backdateDays).toBe(7);
  });
});

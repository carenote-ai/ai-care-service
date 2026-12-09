import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { ERRORS } from "../errors/index.js";
import { IncidentDetail, IncidentListItem } from "../incidents/index.js";
import { MockFallScenario } from "../enums/index.js";
import { IncidentMockFall, MockFallInProgressDetails, MockFallRequest, MockFallResponse, MockFallTargetsResponse } from "./index.js";

// 관리자 모의 낙상 API 형식 (명세 F-ADM-05, 06장 3-11, 부록 B 295·297번). 시험용 가상 값입니다.
const deviceId = "50000000-0000-4000-8000-000000000003";

describe("각본 `MockFallScenario`", () => {
  it("누움 계속(`LYING`)과 회복(`RECOVER`) 둘뿐이다(각본 없는 선택지는 두지 않음)", () => {
    expect(MockFallScenario.options).toEqual(["LYING", "RECOVER"]);
  });
});

describe("`GET /mock-fall-targets`", () => {
  it("스위치 상태와 시뮬레이터 기기 목록을 읽는다", () => {
    const data = { enabled: true, devices: [{ deviceId, label: "시뮬레이터", recipientCode: "TEST-S01", activeIncidentId: null }] };
    expect(MockFallTargetsResponse.parse(data)).toEqual(data);
  });

  it("끝나지 않은 사건이 있으면 그 사건 ID를 싣는다", () => {
    const incidentId = randomUUID();
    const parsed = MockFallTargetsResponse.parse({ enabled: true, devices: [{ deviceId, label: "시뮬레이터", recipientCode: "TEST-S01", activeIncidentId: incidentId }] });
    expect(parsed.devices[0]?.activeIncidentId).toBe(incidentId);
  });

  it("꺼진 환경은 빈 목록이다", () => {
    expect(MockFallTargetsResponse.parse({ enabled: false, devices: [] })).toEqual({ enabled: false, devices: [] });
  });
});

describe("`POST /mock-falls` 요청", () => {
  it("기기와 각본을 받는다", () => {
    expect(MockFallRequest.parse({ deviceId, scenario: "LYING" })).toEqual({ deviceId, scenario: "LYING" });
    expect(MockFallRequest.parse({ deviceId, scenario: "RECOVER" })).toEqual({ deviceId, scenario: "RECOVER" });
  });

  it("각본이 없거나 다른 값이면 받지 않는다(400)", () => {
    expect(MockFallRequest.safeParse({ deviceId }).success).toBe(false);
    expect(MockFallRequest.safeParse({ deviceId, scenario: "NONE" }).success).toBe(false);
    expect(MockFallRequest.safeParse({ deviceId, scenario: null }).success).toBe(false);
  });

  it("기기 ID가 UUID 형식이 아니면 받지 않는다(400)", () => {
    expect(MockFallRequest.safeParse({ deviceId: "simulator", scenario: "LYING" }).success).toBe(false);
  });

  it("다른 키(토큰 등)는 받아도 버린다", () => {
    expect(MockFallRequest.parse({ deviceId, scenario: "LYING", token: "x" })).toEqual({ deviceId, scenario: "LYING" });
  });
});

describe("`POST /mock-falls` 응답과 오류", () => {
  it("만든 사건의 ID·번호·각본·상태", () => {
    const data = { incidentId: randomUUID(), displayNo: "FALL-20261212-0001", scenario: "LYING", status: "NOTIFYING_1ST" };
    expect(MockFallResponse.parse(data)).toEqual(data);
  });

  it("오류 코드 셋의 HTTP 상태 (명세 1장 9)", () => {
    expect(ERRORS.MOCK_FALL_DISABLED.httpStatus).toBe(403);
    expect(ERRORS.MOCK_FALL_DEVICE_NOT_ALLOWED.httpStatus).toBe(409);
    expect(ERRORS.MOCK_FALL_INCIDENT_IN_PROGRESS.httpStatus).toBe(409);
  });

  it("끝나지 않은 사건의 `details`는 사건 ID", () => {
    const incidentId = randomUUID();
    expect(MockFallInProgressDetails.parse({ incidentId })).toEqual({ incidentId });
    expect(MockFallInProgressDetails.safeParse({}).success).toBe(false);
  });
});

describe("사건 응답의 `mockFall`", () => {
  const mark = { scenario: "RECOVER", requestedBy: randomUUID() };

  it("각본과 누른 관리자", () => {
    expect(IncidentMockFall.parse(mark)).toEqual(mark);
    expect(IncidentMockFall.safeParse({ scenario: "RECOVER" }).success).toBe(false);
  });

  it("목록 한 줄과 상세에서 값·`null`·키 없음(담당자 응답)을 모두 읽는다", () => {
    const listShape = IncidentListItem.shape.mockFall;
    const detailShape = IncidentDetail.shape.mockFall;
    for (const shape of [listShape, detailShape]) {
      expect(shape.parse(mark)).toEqual(mark);
      expect(shape.parse(null)).toBeNull();
      expect(shape.parse(undefined)).toBeUndefined();
    }
  });
});

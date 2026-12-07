import { describe, expect, it } from "vitest";
import { evaluateActivation, type ActivationFacts } from "./activation.js";
import { isAlertReachable } from "./alert-reachability.js";

const on = { isNotificationEnabled: true, isEmergencyChannelEnabled: true };

describe("수신 가능 계산 (F-RCP-03 5번, 부록 B 48번)", () => {
  it("로그인이 살아 있고 푸시 토큰의 알림이 모두 켜져 있으면 수신 가능이다", () => {
    expect(isAlertReachable({ hasLiveSession: true, pushTokens: [on] })).toBe(true);
  });

  it("푸시 토큰이 없으면 수신 불가다", () => {
    expect(isAlertReachable({ hasLiveSession: true, pushTokens: [] })).toBe(false);
  });

  it("로그인이 살아 있지 않으면 수신 불가다", () => {
    expect(isAlertReachable({ hasLiveSession: false, pushTokens: [on] })).toBe(false);
  });

  it("앱의 알림 권한이 꺼져 있으면 수신 불가다", () => {
    expect(isAlertReachable({ hasLiveSession: true, pushTokens: [{ isNotificationEnabled: false, isEmergencyChannelEnabled: true }] })).toBe(false);
  });

  it('"긴급" 채널이 꺼져 있으면 수신 불가다', () => {
    expect(isAlertReachable({ hasLiveSession: true, pushTokens: [{ isNotificationEnabled: true, isEmergencyChannelEnabled: false }] })).toBe(false);
  });

  it("폰이 여러 대면 하나라도 알림이 켜져 있으면 수신 가능이다", () => {
    const off = { isNotificationEnabled: false, isEmergencyChannelEnabled: false };
    expect(isAlertReachable({ hasLiveSession: true, pushTokens: [off, on] })).toBe(true);
  });

  it("한 폰에서 권한은 켜지고 채널만 꺼진 것과 다른 폰의 반대 설정은 합쳐 보지 않는다", () => {
    expect(
      isAlertReachable({
        hasLiveSession: true,
        pushTokens: [
          { isNotificationEnabled: true, isEmergencyChannelEnabled: false },
          { isNotificationEnabled: false, isEmergencyChannelEnabled: true },
        ],
      }),
    ).toBe(false);
  });
});

const ready: ActivationFacts = {
  assignments: [
    { userId: "u1", role: "CARE_WORKER", alertPriority: 1, isReachable: true },
    { userId: "u2", role: "SOCIAL_WORKER", alertPriority: 2, isReachable: true },
  ],
  collectionConsentedAt: new Date("2026-12-01T00:00:00Z"),
  healthConsentedAt: new Date("2026-12-01T00:00:00Z"),
  onlineDeviceCount: 1,
};

describe("ACTIVE 전환 조건 (F-RCP-02 1번, F-RCP-03, 01장 2)", () => {
  it("조건이 모두 맞으면 못 채운 것이 없다", () => {
    expect(evaluateActivation(ready)).toEqual([]);
  });

  it("배정이 없으면 ASSIGNMENT다", () => {
    expect(evaluateActivation({ ...ready, assignments: [] })).toEqual(["ASSIGNMENT"]);
  });

  it("2차가 없으면 ASSIGNMENT다", () => {
    expect(evaluateActivation({ ...ready, assignments: [ready.assignments[0]!, { userId: "u3", role: "SOCIAL_WORKER", alertPriority: null, isReachable: true }] })).toEqual(["ASSIGNMENT"]);
  });

  it("사회복지사가 한 명도 없으면 ASSIGNMENT다", () => {
    expect(
      evaluateActivation({
        ...ready,
        assignments: [
          { userId: "u1", role: "CARE_WORKER", alertPriority: 1, isReachable: true },
          { userId: "u2", role: "CARE_WORKER", alertPriority: 2, isReachable: true },
        ],
      }),
    ).toEqual(["ASSIGNMENT"]);
  });

  it("사회복지사가 1·2차가 아니어도(순서 없는 배정) 포함돼 있으면 된다", () => {
    expect(
      evaluateActivation({
        ...ready,
        assignments: [
          { userId: "u1", role: "CARE_WORKER", alertPriority: 1, isReachable: true },
          { userId: "u2", role: "CARE_WORKER", alertPriority: 2, isReachable: true },
          { userId: "u3", role: "SOCIAL_WORKER", alertPriority: null, isReachable: false },
        ],
      }),
    ).toEqual([]);
  });

  it("수집 동의가 없으면 COLLECTION_CONSENT다", () => {
    expect(evaluateActivation({ ...ready, collectionConsentedAt: null })).toEqual(["COLLECTION_CONSENT"]);
  });

  it("건강정보 처리 동의가 없으면 HEALTH_CONSENT다", () => {
    expect(evaluateActivation({ ...ready, healthConsentedAt: null })).toEqual(["HEALTH_CONSENT"]);
  });

  it("온라인 감지 폰이 없으면 ONLINE_DEVICE다", () => {
    expect(evaluateActivation({ ...ready, onlineDeviceCount: 0 })).toEqual(["ONLINE_DEVICE"]);
  });

  it("1차나 2차가 수신 불가이면 ALERT_UNREACHABLE이다", () => {
    expect(evaluateActivation({ ...ready, assignments: [{ ...ready.assignments[0]!, isReachable: false }, ready.assignments[1]!] })).toEqual(["ALERT_UNREACHABLE"]);
    expect(evaluateActivation({ ...ready, assignments: [ready.assignments[0]!, { ...ready.assignments[1]!, isReachable: false }] })).toEqual(["ALERT_UNREACHABLE"]);
  });

  it("못 채운 조건을 모두 돌려준다", () => {
    expect(
      evaluateActivation({ assignments: [], collectionConsentedAt: null, healthConsentedAt: null, onlineDeviceCount: 0 }),
    ).toEqual(["ASSIGNMENT", "COLLECTION_CONSENT", "HEALTH_CONSENT", "ONLINE_DEVICE"]);
  });
});

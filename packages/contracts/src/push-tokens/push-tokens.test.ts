import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PushTokenRegisterRequest, PushTokenRegisterResponse, PushTokenUpdateRequest, PushTokenUpdateResponse } from "./index.js";

const valid = { fcmToken: "k3-test-fcm-token", platform: "ANDROID", isNotificationEnabled: true, isEmergencyChannelEnabled: true };

describe("푸시 토큰 등록 요청 (F-AUTH-06)", () => {
  it("토큰·플랫폼·알림 설정을 받는다", () => {
    expect(PushTokenRegisterRequest.parse(valid)).toEqual(valid);
  });

  it("빈 토큰, 모르는 플랫폼, 빠진 설정은 받지 않는다", () => {
    expect(PushTokenRegisterRequest.safeParse({ ...valid, fcmToken: "" }).success).toBe(false);
    expect(PushTokenRegisterRequest.safeParse({ ...valid, platform: "WEB" }).success).toBe(false);
    expect(PushTokenRegisterRequest.safeParse({ ...valid, isNotificationEnabled: undefined }).success).toBe(false);
    expect(PushTokenRegisterRequest.safeParse({ ...valid, isEmergencyChannelEnabled: "true" }).success).toBe(false);
  });
});

describe("푸시 토큰 등록 응답", () => {
  it("`pushTokenId`만 준다", () => {
    const data = { pushTokenId: randomUUID() };
    expect(PushTokenRegisterResponse.parse(data)).toEqual(data);
    expect(PushTokenRegisterResponse.safeParse({ pushTokenId: "x" }).success).toBe(false);
  });
});

describe("push-tokens 상태 보고 형식", () => {
  const body = { isNotificationEnabled: false, isEmergencyChannelEnabled: true };

  it("알림 권한과 긴급 채널 상태를 둘 다 받습니다", () => {
    expect(PushTokenUpdateRequest.parse(body)).toEqual(body);
    expect(PushTokenUpdateRequest.safeParse({ isNotificationEnabled: false }).success).toBe(false);
    expect(PushTokenUpdateRequest.safeParse({ isEmergencyChannelEnabled: true }).success).toBe(false);
    expect(PushTokenUpdateRequest.safeParse({ ...body, isNotificationEnabled: "false" }).success).toBe(false);
  });

  it("응답은 pushTokenId입니다", () => {
    const data = { pushTokenId: "7f1c2a9e-3b4d-4c5e-8f90-123456789abc" };
    expect(PushTokenUpdateResponse.parse(data)).toEqual(data);
    expect(PushTokenUpdateResponse.safeParse({ pushTokenId: "x" }).success).toBe(false);
  });
});

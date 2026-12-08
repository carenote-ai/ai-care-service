import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PushTokenRegisterRequest, PushTokenRegisterResponse } from "./index.js";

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

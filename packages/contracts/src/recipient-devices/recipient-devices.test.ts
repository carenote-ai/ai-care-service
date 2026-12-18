import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  RecipientDeviceListItem,
  RecipientDeviceMeResponse,
  RecipientDeviceRegistrationRequest,
  RecipientDeviceRegistrationResponse,
  RecipientDeviceRevocationResponse,
  RecipientRegistrationCodeCreateRequest,
  RecipientRegistrationCodeCreateResponse,
  RecipientRegistrationQrPayload,
} from "./index.js";

// 대상자 폰 등록 API 형식 (명세 F-AUTH-11, 이슈 #169). 시험용 가상 값입니다.
const at = "2026-12-17T10:00:00+09:00";

describe("등록 코드 발급", () => {
  it("요청 본문은 비어 있고 모르는 필드는 거부한다", () => {
    expect(RecipientRegistrationCodeCreateRequest.safeParse({}).success).toBe(true);
    expect(RecipientRegistrationCodeCreateRequest.safeParse({ label: "x" }).success).toBe(false);
  });
  it("응답에 코드 원문과 만료·서버 시각이 있다", () => {
    const data = { codeId: randomUUID(), code: "abc", expiresAt: at, serverTime: at };
    expect(RecipientRegistrationCodeCreateResponse.safeParse(data).success).toBe(true);
    expect(RecipientRegistrationCodeCreateResponse.safeParse({ ...data, code: undefined }).success).toBe(false);
  });
});

describe("QR 내용", () => {
  it("kind·https 출처·코드만 받고 이름·주소는 받지 않는다", () => {
    const ok = { kind: "RECIPIENT_PHONE", serverUrl: "https://api.example.com", code: "abc" };
    expect(RecipientRegistrationQrPayload.safeParse(ok).success).toBe(true);
    expect(RecipientRegistrationQrPayload.safeParse({ ...ok, name: "홍길동" }).success).toBe(false);
  });
  it("감지 기기 QR(kind 없음)과 http·경로가 붙은 주소는 거부한다", () => {
    expect(RecipientRegistrationQrPayload.safeParse({ serverUrl: "https://api.example.com", code: "abc" }).success).toBe(false);
    expect(RecipientRegistrationQrPayload.safeParse({ kind: "RECIPIENT_PHONE", serverUrl: "http://api.example.com", code: "abc" }).success).toBe(false);
    expect(RecipientRegistrationQrPayload.safeParse({ kind: "RECIPIENT_PHONE", serverUrl: "https://api.example.com/api/v1", code: "abc" }).success).toBe(false);
  });
});

describe("등록 교환", () => {
  it("fcmToken은 null을 허용하되 필드는 빼지 않는다", () => {
    expect(RecipientDeviceRegistrationRequest.safeParse({ code: "abc", fcmToken: null, appVersion: "1.0.0" }).success).toBe(true);
    expect(RecipientDeviceRegistrationRequest.safeParse({ code: "abc", appVersion: "1.0.0" }).success).toBe(false);
    expect(RecipientDeviceRegistrationRequest.safeParse({ code: "abc", fcmToken: "", appVersion: "1.0.0" }).success).toBe(false);
  });
  it("응답은 토큰을 한 번 싣고 대상자 이름·주소 칸을 두지 않는다", () => {
    const data = { recipientDeviceId: randomUUID(), recipientDeviceToken: "t", serverTime: at };
    expect(RecipientDeviceRegistrationResponse.safeParse(data).success).toBe(true);
    expect(Object.keys(RecipientDeviceRegistrationResponse.shape).sort()).toEqual(["recipientDeviceId", "recipientDeviceToken", "serverTime"]);
  });
});

describe("내 상태·현황·연결 끊기", () => {
  it("me는 ACTIVE만 준다", () => {
    const data = { recipientDeviceId: randomUUID(), status: "ACTIVE", registeredAt: at, serverTime: at, helpRequest: null, selfCheck: null };
    expect(RecipientDeviceMeResponse.safeParse(data).success).toBe(true);
    expect(RecipientDeviceMeResponse.safeParse({ ...data, status: "REVOKED" }).success).toBe(false);
  });
  it("me는 진행 중인 도움 요청과 답 없는 본인 확인 칸을 항상 가진다(없으면 null)", () => {
    const base = { recipientDeviceId: randomUUID(), status: "ACTIVE", registeredAt: at, serverTime: at };
    expect(RecipientDeviceMeResponse.safeParse(base).success).toBe(false);
    const helpRequest = { incidentId: randomUUID(), status: "ESCALATED_119", cancelRemainingSec: 3, callResult: "PENDING" };
    const selfCheck = { incidentId: randomUUID(), requestedAt: at };
    expect(RecipientDeviceMeResponse.safeParse({ ...base, helpRequest, selfCheck }).success).toBe(true);
    expect(RecipientDeviceMeResponse.safeParse({ ...base, helpRequest: { ...helpRequest, cancelRemainingSec: null, callResult: "ACCEPTED" }, selfCheck: null }).success).toBe(true);
    expect(RecipientDeviceMeResponse.safeParse({ ...base, helpRequest: { ...helpRequest, cancelRemainingSec: -1 }, selfCheck: null }).success).toBe(false);
    expect(RecipientDeviceMeResponse.safeParse({ ...base, helpRequest: { ...helpRequest, callResult: "DONE" }, selfCheck: null }).success).toBe(false);
  });
  it("목록 항목에는 토큰 관련 칸이 없다", () => {
    const keys = Object.keys(RecipientDeviceListItem.shape);
    for (const k of keys) expect(k.toLowerCase()).not.toMatch(/token/);
    const item = { id: randomUUID(), recipientId: randomUUID(), status: "ACTIVE", registeredAt: at, revokedAt: null, appVersion: "1.0.0", lastSeenAt: null };
    expect(RecipientDeviceListItem.safeParse(item).success).toBe(true);
  });
  it("끊기 응답은 REVOKED와 끊은 시각이다", () => {
    expect(RecipientDeviceRevocationResponse.safeParse({ id: randomUUID(), status: "REVOKED", revokedAt: at }).success).toBe(true);
    expect(RecipientDeviceRevocationResponse.safeParse({ id: randomUUID(), status: "ACTIVE", revokedAt: at }).success).toBe(false);
  });
});

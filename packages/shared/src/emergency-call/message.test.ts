import type { EmergencyCallTrigger } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { adminCallLink, DISCORD_CONTENT_MAX, MOCK_FALL_MESSAGE_PREFIX, renderMock119Message, TRIGGER_LABEL } from "./message.js";

const INCIDENT_ID = "0b2f6c9e-7c7e-4b6e-8f0e-5f6f7a1d2c3b";
const base = {
  displayNo: "FALL-20261207-0001",
  detectedAt: new Date("2026-12-07T12:05:30.000Z"),
  adminLink: adminCallLink("https://admin.example.test", INCIDENT_ID),
};

describe("모의 119 메시지 내용 (F-ESC-07, 06장 8-7)", () => {
  it("접수 메시지: 사건 번호, 접수 사유, 감지 시각, 재전송 횟수, AD-061 링크만 있다", () => {
    const text = renderMock119Message({ kind: "ACCEPT", ...base, trigger: "NO_RESPONSE", retryCount: 2 });
    expect(text).toContain("[모의 119 신고]");
    expect(text).toContain("FALL-20261207-0001");
    expect(text).toContain("무응답");
    expect(text).toContain("2026-12-07 21:05");
    expect(text).toContain("재전송 횟수: 2");
    expect(text).toContain(`https://admin.example.test/mock-119?incidentId=${INCIDENT_ID}`);
    expect(text.length).toBeLessThanOrEqual(DISCORD_CONTENT_MAX);
  });

  it.each(Object.keys(TRIGGER_LABEL) as EmergencyCallTrigger[])("접수 사유 %s가 구분돼 적힌다", (trigger) => {
    const text = renderMock119Message({ kind: "ACCEPT", ...base, trigger, retryCount: 0 });
    expect(text).toContain(TRIGGER_LABEL[trigger]);
    expect(text).toContain(`(${trigger})`);
  });

  it("접수 사유 다섯 가지의 문구가 서로 다르다", () => {
    expect(new Set(Object.values(TRIGGER_LABEL)).size).toBe(5);
  });

  it("재확인 결과·위험 지속 같은 상태 문구를 적지 않는다(신고 경로만 적음)", () => {
    for (const trigger of Object.keys(TRIGGER_LABEL) as EmergencyCallTrigger[]) {
      const text = renderMock119Message({ kind: "ACCEPT", ...base, trigger, retryCount: 0 });
      expect(text).not.toContain("위험 지속");
      expect(text).not.toContain("낙상 의심");
    }
  });

  it("정상 회복 메시지: 정상 회복, 사건 번호, 회복 판정 시각, AD-061 링크", () => {
    const text = renderMock119Message({ kind: "RECOVERED", displayNo: base.displayNo, recoveredAt: new Date("2026-12-07T12:20:00.000Z"), adminLink: base.adminLink });
    expect(text).toContain("정상 회복");
    expect(text).toContain("FALL-20261207-0001");
    expect(text).toContain("2026-12-07 21:20");
    expect(text).toContain(base.adminLink);
  });

  it("허용 목록 밖의 필드(이름·주소 등)가 섞이면 만들지 않는다", () => {
    const withExtra = { kind: "ACCEPT", ...base, trigger: "NO_RESPONSE", retryCount: 0, recipientName: "홍길동", address: "서울시 어딘가" } as never;
    expect(() => renderMock119Message(withExtra)).toThrow();
  });

  it("2000자를 넘기면 만들지 않는다", () => {
    expect(() => renderMock119Message({ kind: "ACCEPT", ...base, adminLink: `https://admin.example.test/${"a".repeat(2100)}`, trigger: "MANUAL", retryCount: 0 })).toThrow(/2000/);
  });
});

describe("AD-061 링크", () => {
  it("기본 주소 끝의 /를 정리하고 사건 ID만 붙인다", () => {
    expect(adminCallLink("https://admin.example.test/", INCIDENT_ID)).toBe(`https://admin.example.test/mock-119?incidentId=${INCIDENT_ID}`);
  });

  it("기본 주소가 http(s)가 아니면 만들지 않는다", () => {
    expect(() => adminCallLink("javascript:alert(1)", INCIDENT_ID)).toThrow("ADMIN_WEB_BASE_URL");
  });
});

describe("관리자 모의 낙상 사건의 메시지 (F-ADM-05 7번, 06장 8-7, #415)", () => {
  it("첫머리에 [모의 낙상]을 붙이고 다른 항목은 같다", () => {
    const input = { kind: "ACCEPT" as const, ...base, trigger: "NO_RESPONSE" as const, retryCount: 0 };
    const plain = renderMock119Message(input);
    const mock = renderMock119Message(input, { isMockFall: true });
    expect(mock).toBe(`${MOCK_FALL_MESSAGE_PREFIX} ${plain}`);
    expect(mock.startsWith("[모의 낙상] [모의 119 신고]")).toBe(true);
  });

  it("정상 회복 메시지에도 붙는다", () => {
    const text = renderMock119Message({ kind: "RECOVERED", displayNo: base.displayNo, recoveredAt: base.detectedAt, adminLink: base.adminLink }, { isMockFall: true });
    expect(text.split("\n")[0]).toBe("[모의 낙상] [모의 119 신고] 정상 회복");
  });

  it("모의 사건이 아니면 붙지 않는다", () => {
    expect(renderMock119Message({ kind: "ACCEPT", ...base, trigger: "MANUAL", retryCount: 0 }, { isMockFall: false })).not.toContain(MOCK_FALL_MESSAGE_PREFIX);
  });
});

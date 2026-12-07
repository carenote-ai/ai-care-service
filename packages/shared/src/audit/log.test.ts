import { describe, expect, it } from "vitest";
import { AUDIT_ACTIONS, groupOf, isEmergencyAuditAction, targetTypeOf, type AuditAction } from "./actions.js";
import { AuditInputError, createAuditLog, type AuditEntryInput } from "./log.js";
import { AuditDetailError } from "./pii.js";
import { MemoryAuditStore, uuid } from "./test-helpers.js";

const fixedNow = new Date("2026-12-07T01:02:03.000Z");

function setup() {
  const store = new MemoryAuditStore();
  const audit = createAuditLog({ store, now: () => fixedNow });
  return { store, audit };
}

const userActor = () => ({ type: "USER" as const, id: uuid() });

function entryFor(action: AuditAction): AuditEntryInput {
  return { action, actor: userActor(), targetId: action === "ADMIN_SETTINGS_VIEWED" ? null : uuid(), result: "SUCCESS" };
}

describe("동작 코드 (명세 02 F-OPS-05 표)", () => {
  it("표의 여섯 분류가 모두 있고, 명세가 정한 기기 보안 이벤트 코드 둘이 그대로 있다", () => {
    const groups = new Set(AUDIT_ACTIONS.map(groupOf));
    expect([...groups].sort()).toEqual(["계정", "관리자", "기기", "대상자", "보고서", "사건"].sort());
    expect(AUDIT_ACTIONS).toContain("DEVICE_EVENT_TOO_OLD");
    expect(AUDIT_ACTIONS).toContain("DEVICE_EVENT_MISMATCH");
  });

  it("비상 기록은 사건 대응 화면의 열람 셋, 자동 신고의 주소 복호화, 조치 저장(#108)에만 쓴다. 관리자 동작은 없다", () => {
    const emergency = AUDIT_ACTIONS.filter(isEmergencyAuditAction);
    expect(emergency.sort()).toEqual(
      ["EMERGENCY_CALL_ADDRESS_DECRYPTED", "INCIDENT_ACTION_RECORDED", "INCIDENT_ADDRESS_VIEWED", "INCIDENT_LIVE_VIEWED", "INCIDENT_PHONE_VIEWED"].sort(),
    );
    expect(AUDIT_ACTIONS.filter((a) => groupOf(a) === "관리자").some(isEmergencyAuditAction)).toBe(false);
  });
});

describe("기록 함수", () => {
  it("동작 코드를 하나씩 넣어 부르면 감사 로그가 한 줄씩 생긴다", async () => {
    const { audit, store } = setup();
    for (const action of AUDIT_ACTIONS) {
      const written = await audit.record(entryFor(action));
      expect(written.inserted).toBe(true);
    }
    expect(store.rows).toHaveLength(AUDIT_ACTIONS.length);
    expect(store.rows.map((r) => r.action)).toEqual(AUDIT_ACTIONS);
    for (const row of store.rows) {
      expect(row.targetType).toBe(targetTypeOf(row.action as AuditAction));
    }
  });

  it("누가·무엇을·어떤 대상에·언제·결과를 한 줄에 담는다", async () => {
    const { audit, store } = setup();
    const actorId = uuid();
    const targetId = uuid();
    await audit.record({
      action: "INCIDENT_ACTION_RECORDED",
      actor: { type: "USER", id: actorId },
      targetId,
      result: "SUCCESS",
      detail: { actionType: "DISPATCH" },
      traceId: "trace-1",
    });
    expect(store.rows[0]).toMatchObject({
      actorType: "USER",
      actorId,
      action: "INCIDENT_ACTION_RECORDED",
      targetType: "INCIDENT",
      targetId,
      result: "SUCCESS",
      detail: { actionType: "DISPATCH" },
      occurredAt: fixedNow,
      traceId: "trace-1",
    });
    expect(store.rows[0]?.eventId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("자동 신고의 주소 복호화는 주체 SYSTEM이고 ID가 없다", async () => {
    const { audit, store } = setup();
    await audit.record({ action: "EMERGENCY_CALL_ADDRESS_DECRYPTED", actor: { type: "SYSTEM" }, targetId: uuid(), result: "SUCCESS" });
    expect(store.rows[0]).toMatchObject({ actorType: "SYSTEM", actorId: null });
  });

  it("기기 보안 이벤트는 주체 DEVICE와 detail.securityEvent로 남긴다", async () => {
    const { audit, store } = setup();
    await audit.record({
      action: "DEVICE_EVENT_TOO_OLD",
      actor: { type: "DEVICE", id: uuid() },
      targetId: uuid(),
      result: "FAILURE",
      detail: { securityEvent: true },
    });
    expect(store.rows[0]).toMatchObject({ actorType: "DEVICE", detail: { securityEvent: true } });
  });

  it("일괄 기록에 3건을 넘기면 감사 로그가 3줄 생긴다 (일괄 승인도 건별)", async () => {
    const { audit, store } = setup();
    const batchId = uuid();
    const reports = [uuid(), uuid(), uuid()];
    const written = await audit.recordMany(
      reports.map((reportId) => ({
        action: "REPORT_APPROVED" as const,
        actor: userActor(),
        targetId: reportId,
        result: "SUCCESS" as const,
        detail: { batchId },
      })),
    );
    expect(written).toHaveLength(3);
    expect(store.rows).toHaveLength(3);
    expect(store.rows.map((r) => r.targetId)).toEqual(reports);
    expect(new Set(store.rows.map((r) => r.eventId)).size).toBe(3);
  });

  it("일괄 기록 가운데 한 건이 틀리면 하나도 저장하지 않는다", async () => {
    const { audit, store } = setup();
    const good = entryFor("REPORT_APPROVED");
    await expect(audit.recordMany([good, { ...good, targetId: "not-a-uuid" }, good])).rejects.toBeInstanceOf(AuditInputError);
    expect(store.rows).toHaveLength(0);
  });

  it("같은 event_id로 다시 부르면 저장하지 않는다", async () => {
    const { audit, store } = setup();
    const entry = { ...entryFor("REPORT_VIEWED"), eventId: uuid() };
    expect((await audit.record(entry)).inserted).toBe(true);
    expect((await audit.record(entry)).inserted).toBe(false);
    expect(store.rows).toHaveLength(1);
  });

  it("한 번에 같은 event_id가 둘 들어 있으면 첫 번째만 새로 넣은 것으로 센다", async () => {
    const { audit, store } = setup();
    const entry = { ...entryFor("REPORT_VIEWED"), eventId: uuid() };
    const written = await audit.recordMany([entry, entry]);
    expect(written.map((w) => w.inserted)).toEqual([true, false]);
    expect(store.rows).toHaveLength(1);
  });

  it("late를 켜면 detail에 '늦게 기록됨'과 기록한 시각을 넣고 본 시각은 그대로 둔다", async () => {
    const { audit, store } = setup();
    const seenAt = new Date("2026-12-06T23:00:00.000Z");
    await audit.record({ ...entryFor("INCIDENT_ADDRESS_VIEWED"), occurredAt: seenAt, late: true });
    expect(store.rows[0]?.occurredAt).toEqual(seenAt);
    expect(store.rows[0]?.detail).toMatchObject({ lateRecorded: true, lateRecordedAt: fixedNow.toISOString() });
  });

  it("모르는 동작 코드와 UUID가 아닌 ID는 저장하지 않는다", async () => {
    const { audit, store } = setup();
    await expect(audit.record({ ...entryFor("REPORT_VIEWED"), action: "NOPE" as AuditAction })).rejects.toBeInstanceOf(AuditInputError);
    await expect(audit.record({ ...entryFor("REPORT_VIEWED"), actor: { type: "USER", id: "홍길동" } })).rejects.toBeInstanceOf(AuditInputError);
    await expect(audit.record({ ...entryFor("REPORT_VIEWED"), eventId: "x" })).rejects.toBeInstanceOf(AuditInputError);
    expect(store.rows).toHaveLength(0);
  });

  it("수정·삭제 함수가 없다", () => {
    const { audit, store } = setup();
    expect(Object.keys(audit).sort()).toEqual(["record", "recordMany"]);
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(store)).filter((n) => /update|delete|remove/i.test(n))).toEqual([]);
  });
});

describe("개인정보", () => {
  it("이름·주소·전화번호 키가 든 detail은 저장하지 않는다", async () => {
    const { audit, store } = setup();
    for (const detail of [
      { name: "김순이" },
      { recipientName: "김순이" },
      { phone: "010-1234-5678" },
      { nested: { guardianPhone: "01012345678" } },
      { addressDetail: "서울시 어딘가 1-1" },
      { list: [{ address: "서울시" }] },
    ]) {
      await expect(audit.record({ ...entryFor("RECIPIENT_UPDATED"), detail })).rejects.toBeInstanceOf(AuditDetailError);
    }
    expect(store.rows).toHaveLength(0);
  });

  it("전화번호 모양의 값은 키 이름이 달라도 저장하지 않는다", async () => {
    const { audit, store } = setup();
    for (const note of ["010-1234-5678", "연락처 01012345678", "02-123-4567", "연락처01012345678", "tel:0212345678"]) {
      await expect(audit.record({ ...entryFor("RECIPIENT_UPDATED"), detail: { note } })).rejects.toBeInstanceOf(AuditDetailError);
    }
    expect(store.rows).toHaveLength(0);
  });

  it("ID·시각·개수는 들어간다. UUID와 ISO 시각을 전화번호로 오인하지 않는다", async () => {
    const { audit, store } = setup();
    const detail = { reportIds: [uuid(), "00000000-0000-4000-8000-012345678901"], seenAt: "2026-12-07T01:02:03.000Z", minutes: 7, securityEvent: true };
    await audit.record({ ...entryFor("REPORT_QUESTION_ASKED"), detail });
    expect(store.rows[0]?.detail).toEqual(detail);
  });

  it("숫자 사이에 a~f가 낀 UUID와 16진수 ID를 전화번호로 오인하지 않는다", async () => {
    // 무작위 UUID의 0.24%가 이런 모양입니다. 걸리면 낙상 이벤트가 500으로 떨어져 사건이 생기지 않습니다(#100 경로).
    const { audit, store } = setup();
    const detail = {
      eventId: "8d2f80a9-b3f5-439a-b081-0206141d6724", // b + 081-0206141 + d
      incidentIds: ["13c6a721-72ff-472c-ace7-b018268503c5", "95d10075-b09a-498a-947e-0f0178322996"], // b + 018268503 + c, f + 0178322996
      digest: "c3ab8ff13720e8ad9047dd39466b3c8974e592c2fa383d4a3960714caef0c4f2",
    };
    await audit.record({ ...entryFor("REPORT_QUESTION_ASKED"), detail });
    expect(store.rows[0]?.detail).toEqual(detail);
  });

  it("오류 메시지에는 값이 아니라 위치만 담긴다", async () => {
    const { audit } = setup();
    const err = await audit.record({ ...entryFor("RECIPIENT_UPDATED"), detail: { guardian: { phone: "010-1234-5678" } } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AuditDetailError);
    expect((err as Error).message).toContain("guardian.phone");
    expect((err as Error).message).not.toContain("010-1234-5678");
  });
});

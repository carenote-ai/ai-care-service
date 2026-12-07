import { describe, expect, it, vi } from "vitest";
import { AUDIT_FALLBACK, parseFallbackLine, withEmergencyAudit, type EmergencyAuditEntry } from "./fallback.js";
import { AuditInputError, createAuditLog } from "./log.js";
import { collectLogger, MemoryAuditStore, uuid } from "./test-helpers.js";

// 기다리는 시간은 시험용 값입니다(운영 값은 설정에서 옵니다).
const TIMEOUT_MS = 30;

function setup() {
  const store = new MemoryAuditStore();
  const audit = createAuditLog({ store });
  const log = collectLogger();
  const entry: EmergencyAuditEntry = {
    action: "INCIDENT_ADDRESS_VIEWED",
    actor: { type: "USER", id: uuid() },
    targetId: uuid(),
    traceId: "trace-9",
  };
  const run = vi.fn(async () => "복호화된 값");
  const authorize = vi.fn(async () => undefined);
  const call = (over: Partial<Parameters<typeof withEmergencyAudit<string>>[0]> = {}) =>
    withEmergencyAudit<string>({ audit, logger: log.logger, entry, timeoutMs: TIMEOUT_MS, authorize, run, ...over });
  return { store, audit, log, entry, run, authorize, call };
}

describe("withEmergencyAudit (비상 기록 감싸기)", () => {
  it("저장이 되면 결과를 돌려주고 감사 로그 한 줄만 남기며 비상 기록은 없다", async () => {
    const { call, store, log } = setup();
    expect(await call()).toBe("복호화된 값");
    expect(store.rows).toHaveLength(1);
    expect(store.rows[0]).toMatchObject({ action: "INCIDENT_ADDRESS_VIEWED", result: "SUCCESS", traceId: "trace-9" });
    expect(log.lines).toHaveLength(0);
  });

  it("저장을 막은 채 부르면 결과가 돌아오고 서버 로그에 AUDIT_FALLBACK 한 줄이 남는다", async () => {
    const { call, store, log, entry } = setup();
    store.failing = true;
    expect(await call()).toBe("복호화된 값");
    expect(store.rows).toHaveLength(0);
    const fallback = log.records().filter((r) => r.msg === AUDIT_FALLBACK);
    expect(fallback).toHaveLength(1);
    expect(log.lines).toHaveLength(1);
    expect(Object.keys(fallback[0] ?? {}).sort()).toEqual(
      ["action", "actorId", "actorType", "eventId", "level", "msg", "occurredAt", "service", "targetId", "traceId", "ts"].sort(),
    );
    expect(fallback[0]).toMatchObject({
      actorType: "USER",
      actorId: entry.actor.type === "SYSTEM" ? null : entry.actor.id,
      action: "INCIDENT_ADDRESS_VIEWED",
      targetId: entry.targetId,
      traceId: "trace-9",
    });
  });

  it("저장이 시간 안에 끝나지 않아도 결과가 돌아오고 AUDIT_FALLBACK이 남는다", async () => {
    const { call, store, log } = setup();
    store.hanging = true;
    expect(await call()).toBe("복호화된 값");
    expect(log.records().filter((r) => r.msg === AUDIT_FALLBACK)).toHaveLength(1);
    store.releaseHung();
  });

  it("비상 기록 줄에는 개인정보 값이 없다 (복호화된 값, 이름, 전화번호)", async () => {
    const { call, store, log } = setup();
    store.failing = true;
    await call({ run: async () => "서울시 어딘가 1-1 010-1234-5678 김순이" });
    expect(log.lines[0]).not.toMatch(/서울시|010-1234|김순이/);
  });

  it("자동 신고의 주소 복호화는 주체 SYSTEM으로 남고 저장이 실패해도 신고를 멈추지 않는다", async () => {
    const { call, store, log } = setup();
    store.failing = true;
    const result = await call({ entry: { action: "EMERGENCY_CALL_ADDRESS_DECRYPTED", actor: { type: "SYSTEM" }, targetId: uuid() } });
    expect(result).toBe("복호화된 값");
    expect(log.records()[0]).toMatchObject({ msg: AUDIT_FALLBACK, actorType: "SYSTEM", actorId: null });
  });

  it("권한 검사가 실패하면 보여 주지 않는다: 복호화도 저장도 비상 기록도 없이 예외가 그대로 나온다", async () => {
    const { call, store, log, run } = setup();
    store.failing = true;
    const denied = new Error("권한 없음");
    await expect(call({ authorize: async () => Promise.reject(denied) })).rejects.toBe(denied);
    expect(run).not.toHaveBeenCalled();
    expect(log.lines).toHaveLength(0);
    expect(store.rows).toHaveLength(0);
  });

  it("권한 검사 → 복호화 → 저장 순이다", async () => {
    const { call, audit } = setup();
    const order: string[] = [];
    const spy = vi.spyOn(audit, "record").mockImplementation(async (e) => {
      order.push("save");
      return { eventId: e.eventId ?? "", inserted: true };
    });
    await call({
      authorize: () => void order.push("authorize"),
      run: () => {
        order.push("run");
        return "값";
      },
    });
    expect(order).toEqual(["authorize", "run", "save"]);
    spy.mockRestore();
  });

  it("복호화가 실패하면 저장하지 않고 예외를 그대로 낸다", async () => {
    const { call, store, log } = setup();
    const boom = new Error("복호화 실패");
    await expect(call({ run: async () => Promise.reject(boom) })).rejects.toBe(boom);
    expect(store.rows).toHaveLength(0);
    expect(log.lines).toHaveLength(0);
  });

  it("관리자 화면의 동작에는 비상 기록을 쓸 수 없다: 권한 검사도 하기 전에 거부한다", async () => {
    const { call, authorize, run } = setup();
    const adminEntry = { action: "ADMIN_REPORT_VIEWED", actor: { type: "USER", id: uuid() }, targetId: uuid() } as unknown as EmergencyAuditEntry;
    await expect(call({ entry: adminEntry })).rejects.toBeInstanceOf(AuditInputError);
    expect(authorize).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("onFallback은 비상 기록이 남을 때만 한 번 불리고, 개인정보 없이 번호와 결과만 받는다", async () => {
    const { call, store, entry } = setup();
    const onFallback = vi.fn();
    await call({ onFallback });
    expect(onFallback).not.toHaveBeenCalled();
    store.failing = true;
    await call({ onFallback });
    expect(onFallback).toHaveBeenCalledTimes(1);
    const info = onFallback.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.keys(info).sort()).toEqual(["eventId", "occurredAt", "outcome", "targetId", "traceId"]);
    expect(info).toMatchObject({ targetId: entry.targetId, outcome: "FAILED", traceId: "trace-9" });
    store.failing = false;
    store.hanging = true;
    await call({ onFallback });
    expect(onFallback.mock.calls[1]?.[0]).toMatchObject({ outcome: "TIMEOUT" });
    store.releaseHung();
  });

  it("onFallback이 끝나지 않아도 결과는 바로 돌아오고, 던지거나 거절해도 결과는 그대로다", async () => {
    const { call, store, log } = setup();
    store.failing = true;
    expect(await call({ onFallback: () => new Promise<void>(() => undefined) })).toBe("복호화된 값");
    expect(await call({ onFallback: () => Promise.reject(new Error("알림 실패")) })).toBe("복호화된 값");
    expect(
      await call({
        onFallback: () => {
          throw new Error("동기 실패");
        },
      }),
    ).toBe("복호화된 값");
    await new Promise((r) => setTimeout(r, 10));
    // 비상 기록 줄은 호출마다 한 줄이고, 알림 처리 실패는 값 없이 경고로만 남습니다.
    expect(log.records().filter((r) => r.msg === AUDIT_FALLBACK)).toHaveLength(3);
    expect(log.lines.join("\n")).not.toContain("알림 실패");
  });

  it("기다리는 시간이 0 이하이면 거부한다 (기본값을 두지 않는다)", async () => {
    const { call } = setup();
    await expect(call({ timeoutMs: 0 })).rejects.toBeInstanceOf(AuditInputError);
    await expect(call({ timeoutMs: Number.NaN })).rejects.toBeInstanceOf(AuditInputError);
  });
});

describe("parseFallbackLine", () => {
  async function fallbackLineOf(entryOver: Partial<EmergencyAuditEntry> = {}) {
    const { call, store, log, entry } = setup();
    store.failing = true;
    await call({ entry: { ...entry, ...entryOver } });
    return { line: log.lines[0] ?? "", entry: { ...entry, ...entryOver } };
  }

  it("비상 기록 줄을 감사 로그 입력으로 바꾼다", async () => {
    const { line, entry } = await fallbackLineOf();
    const parsed = parseFallbackLine(line);
    expect(parsed.kind).toBe("entry");
    if (parsed.kind !== "entry") return;
    expect(parsed.entry).toMatchObject({
      action: "INCIDENT_ADDRESS_VIEWED",
      actor: entry.actor,
      targetId: entry.targetId,
      result: "SUCCESS",
      late: true,
      traceId: "trace-9",
    });
    expect(parsed.entry.occurredAt).toBeInstanceOf(Date);
  });

  it("주체 SYSTEM 줄도 읽는다", async () => {
    const { line } = await fallbackLineOf({ action: "EMERGENCY_CALL_ADDRESS_DECRYPTED", actor: { type: "SYSTEM" } });
    const parsed = parseFallbackLine(line);
    expect(parsed).toMatchObject({ kind: "entry", entry: { actor: { type: "SYSTEM" } } });
  });

  it("다른 로그 줄과 JSON이 아닌 줄은 건너뛴다", () => {
    expect(parseFallbackLine("서버가 시작됐습니다")).toEqual({ kind: "skip" });
    expect(parseFallbackLine(JSON.stringify({ msg: "다른 로그" }))).toEqual({ kind: "skip" });
    expect(parseFallbackLine("")).toEqual({ kind: "skip" });
  });

  it("형식이 틀린 비상 기록 줄은 어느 칸이 틀렸는지만 알려 주고 값은 담지 않는다", () => {
    const bad = JSON.stringify({ msg: AUDIT_FALLBACK, eventId: "010-1234-5678", actorType: "USER", actorId: null, action: "ADMIN_REPORT_VIEWED", targetId: uuid(), occurredAt: "어제" });
    const parsed = parseFallbackLine(bad);
    expect(parsed.kind).toBe("invalid");
    if (parsed.kind !== "invalid") return;
    expect(parsed.reason).toContain("eventId");
    expect(parsed.reason).toContain("action");
    expect(parsed.reason).toContain("occurredAt");
    expect(parsed.reason).not.toContain("010-1234-5678");
  });

  it("주체 종류와 ID가 맞지 않는 줄은 거부한다", () => {
    const base = { msg: AUDIT_FALLBACK, eventId: uuid(), action: "INCIDENT_ADDRESS_VIEWED", targetId: uuid(), occurredAt: "2026-12-07T01:00:00.000Z" };
    expect(parseFallbackLine(JSON.stringify({ ...base, actorType: "USER", actorId: null })).kind).toBe("invalid");
    expect(parseFallbackLine(JSON.stringify({ ...base, actorType: "SYSTEM", actorId: uuid() })).kind).toBe("invalid");
  });
});

import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../config/index.js";
import { createMemoryDedupe, createOpsAlerter, FakeOpsAlertTransport, type OpsAlertInput, type SendOpsAlert } from "../ops-alert/index.js";
import { fakePush } from "../push/fake-push.js";
import { createFallbackOpsAlert } from "./fallback-alert.js";
import { AUDIT_FALLBACK, emergencyAuditPolicyFromConfig, withEmergencyAudit, type AuditFallbackInfo, type EmergencyAuditEntry } from "./fallback.js";
import { createAuditLog } from "./log.js";
import { collectLogger, MemoryAuditStore, uuid } from "./test-helpers.js";

// 시간 값은 설정 파일에서 읽어 기대값을 계산합니다(코드에 2, 10을 직접 쓰지 않습니다).
const config = loadConfig();
const policy = emergencyAuditPolicyFromConfig(config);
const INTERVAL_MS = policy.alertIntervalMin * 60_000;
// 구간 경계에 걸리지 않게 구간 한가운데에서 시작합니다.
const START = Math.floor(Date.parse("2026-12-07T01:00:00.000Z") / INTERVAL_MS) * INTERVAL_MS + INTERVAL_MS / 2;

function info(over: Partial<AuditFallbackInfo> = {}): AuditFallbackInfo {
  return { eventId: uuid(), targetId: uuid(), outcome: "FAILED", occurredAt: new Date(START), traceId: "trace-7", ...over };
}

function setup() {
  const { logger, lines, records } = collectLogger();
  const transport = new FakeOpsAlertTransport(logger, fakePush.alwaysSuccess());
  const sendOpsAlert = createOpsAlerter({
    transport,
    dedupe: createMemoryDedupe(),
    logger,
    policy: { attempts: 3, delaysSec: [2, 5], timeoutSec: 5 },
    sleep: () => Promise.resolve(),
  });
  let clock = START;
  const notify = createFallbackOpsAlert({ sendOpsAlert, logger, intervalMin: policy.alertIntervalMin, now: () => new Date(clock) });
  return { logger, lines, records, transport, sendOpsAlert, notify, advance: (ms: number) => void (clock += ms), setClock: (ms: number) => void (clock = ms) };
}

describe("emergencyAuditPolicyFromConfig (설정 값 넘기기)", () => {
  it("저장 대기는 초를 밀리초로 바꾸고 알림 간격은 분 그대로 돌려준다", () => {
    expect(policy.timeoutMs).toBe(config.audit.fallback_save_timeout_sec * 1000);
    expect(policy.alertIntervalMin).toBe(config.audit.fallback_alert_interval_min);
  });
});

describe("createFallbackOpsAlert (비상 기록 운영 알림)", () => {
  it("비상 기록이 생기면 사건 번호만 알린다 (종류 AUDIT_EMERGENCY_RECORD)", async () => {
    const { notify, transport } = setup();
    const f = info();
    await notify(f);
    expect(transport.sent).toHaveLength(1);
    const text = transport.sent[0] ?? "";
    expect(text).toContain("AUDIT_EMERGENCY_RECORD");
    expect(text).toContain(f.targetId);
    // 이벤트 번호·추적 번호·누가·동작은 알림에 싣지 않습니다.
    expect(text).not.toContain(f.eventId);
    expect(text).not.toContain("trace-7");
    expect(text).not.toContain("INCIDENT_ADDRESS_VIEWED");
  });

  it("같은 사건에서 구간 안에 다시 생기면 알림은 한 번만 간다", async () => {
    const { notify, transport, advance } = setup();
    const f = info();
    await notify(f);
    advance(INTERVAL_MS / 4);
    await notify({ ...f, eventId: uuid() });
    await notify({ ...f, eventId: uuid(), outcome: "TIMEOUT" });
    expect(transport.sent).toHaveLength(1);
  });

  it("구간이 지나고 같은 장애가 이어지면 다시 한 번 보낸다", async () => {
    const { notify, transport, advance } = setup();
    const f = info();
    await notify(f);
    advance(INTERVAL_MS); // 다음 구간
    await notify({ ...f, eventId: uuid() });
    await notify({ ...f, eventId: uuid() });
    expect(transport.sent).toHaveLength(2);
  });

  it("다른 사건은 사건 번호가 달라 각각 알린다", async () => {
    const { notify, transport } = setup();
    await notify(info());
    await notify(info());
    expect(transport.sent).toHaveLength(2);
  });

  it("저장 실패와 시간 초과를 사유 코드로 구분한다 (대문자 코드만)", async () => {
    const { notify, transport } = setup();
    await notify(info({ outcome: "FAILED" }));
    await notify(info({ outcome: "TIMEOUT" }));
    expect(transport.sent[0]).toContain("AUDIT_SAVE_FAILED");
    expect(transport.sent[1]).toContain("AUDIT_SAVE_TIMEOUT");
  });

  it("알림 발송이 끝내 실패해도 던지지 않는다", async () => {
    const { notify, transport } = setup();
    transport.setMode(fakePush.alwaysFail());
    await expect(notify(info())).resolves.toBeUndefined();
  });

  it("보내는 함수가 던져도 던지지 않고 사건 번호와 값 없이 경고만 남긴다", async () => {
    const { logger, lines, records } = setup();
    const boom = vi.fn(() => Promise.reject(new Error("서울시 1-1 010-1234-5678 김순이")));
    const notify = createFallbackOpsAlert({ sendOpsAlert: boom as unknown as SendOpsAlert, logger, intervalMin: policy.alertIntervalMin });
    await expect(notify(info())).resolves.toBeUndefined();
    expect(records().some((r) => r.level === "warn")).toBe(true);
    expect(lines.join("\n")).not.toMatch(/서울시|010-1234|김순이/);
  });

  it("보내는 함수가 동기로 던져도 던지지 않는다", async () => {
    const { logger } = setup();
    const notify = createFallbackOpsAlert({
      sendOpsAlert: (() => {
        throw new Error("동기 오류");
      }) as unknown as SendOpsAlert,
      logger,
      intervalMin: policy.alertIntervalMin,
    });
    await expect(notify(info())).resolves.toBeUndefined();
  });

  it("사건 번호가 없는 비상 기록은 보내지 않고 입력 오류만 로그에 남는다", async () => {
    const { notify, transport, records } = setup();
    await notify(info({ targetId: null }));
    expect(transport.sent).toHaveLength(0);
    expect(records().some((r) => r.level === "error")).toBe(true);
  });

  it("보내는 입력에 구간 구분 값과 추적 번호가 들어간다 (알림 본문에는 싣지 않음)", async () => {
    const { logger } = setup();
    const inputs: OpsAlertInput[] = [];
    const notify = createFallbackOpsAlert({
      sendOpsAlert: (input) => {
        inputs.push(input);
        return Promise.resolve({ status: "SENT", attempts: 1 });
      },
      logger,
      intervalMin: policy.alertIntervalMin,
      now: () => new Date(START),
    });
    const f = info();
    await notify(f);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]).toMatchObject({ kind: "AUDIT_EMERGENCY_RECORD", subjectId: f.targetId, reason: "AUDIT_SAVE_FAILED", traceId: "trace-7" });
    expect(inputs[0]?.discriminator).toMatch(/^[A-Za-z0-9:_.-]{1,64}$/);
  });

  it("간격이 양의 정수가 아니면 만들 때 거부한다 (기본값을 두지 않는다)", () => {
    const { logger, sendOpsAlert } = setup();
    for (const intervalMin of [0, -1, 1.5, Number.NaN]) {
      expect(() => createFallbackOpsAlert({ sendOpsAlert, logger, intervalMin })).toThrow();
    }
  });
});

describe("withEmergencyAudit + 운영 알림 (끝에서 끝)", () => {
  function wired() {
    const store = new MemoryAuditStore();
    const audit = createAuditLog({ store });
    const { logger, lines, records } = collectLogger();
    const transport = new FakeOpsAlertTransport(logger, fakePush.alwaysSuccess());
    const sendOpsAlert = createOpsAlerter({
      transport,
      dedupe: createMemoryDedupe(),
      logger,
      policy: { attempts: 3, delaysSec: [2, 5], timeoutSec: 5 },
      sleep: () => Promise.resolve(),
    });
    const onFallback = createFallbackOpsAlert({ sendOpsAlert, logger, intervalMin: policy.alertIntervalMin, now: () => new Date(START) });
    const entry: EmergencyAuditEntry = { action: "INCIDENT_ADDRESS_VIEWED", actor: { type: "USER", id: uuid() }, targetId: uuid(), traceId: "trace-9" };
    const call = (over: Partial<Parameters<typeof withEmergencyAudit<string>>[0]> = {}) =>
      withEmergencyAudit<string>({
        audit,
        logger,
        entry,
        timeoutMs: 30,
        authorize: () => undefined,
        run: () => "복호화된 값",
        onFallback,
        ...over,
      });
    return { store, lines, records, transport, entry, call };
  }

  it("저장이 실패하면 값은 그대로 돌아오고 사건 번호만 담긴 알림이 한 번 간다", async () => {
    const { call, store, transport, entry } = wired();
    store.failing = true;
    expect(await call()).toBe("복호화된 값");
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0]).toContain(entry.targetId as string);
    expect(transport.sent[0]).not.toMatch(/복호화된 값/);
    if (entry.actor.type === "USER") expect(transport.sent[0]).not.toContain(entry.actor.id);
  });

  it("저장이 되면 알림이 가지 않는다", async () => {
    const { call, transport } = wired();
    expect(await call()).toBe("복호화된 값");
    await new Promise((r) => setTimeout(r, 20));
    expect(transport.sent).toHaveLength(0);
    expect(transport.attemptCount).toBe(0);
  });

  it("같은 장애 동안 여러 번 열어도 같은 사건이면 알림은 한 번이다 (비상 기록 줄은 매번 남는다)", async () => {
    const { call, store, transport, records } = wired();
    store.failing = true;
    await call();
    await call();
    await call();
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(transport.sent).toHaveLength(1);
    expect(records().filter((r) => r.msg === AUDIT_FALLBACK)).toHaveLength(3);
  });

  it("알림이 끝나지 않고 매달려도 결과는 바로 돌아온다", async () => {
    const { call, store } = wired();
    store.failing = true;
    const never = vi.fn(() => new Promise<void>(() => undefined));
    const started = Date.now();
    expect(await call({ onFallback: never })).toBe("복호화된 값");
    expect(Date.now() - started).toBeLessThan(1000);
    expect(never).toHaveBeenCalledTimes(1);
  });

  it("알림 함수가 거절하거나 던져도 결과는 그대로 돌아오고 처리되지 않은 거절이 없다", async () => {
    const { call, store, records } = wired();
    store.failing = true;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      expect(await call({ onFallback: () => Promise.reject(new Error("알림 실패")) })).toBe("복호화된 값");
      expect(
        await call({
          onFallback: () => {
            throw new Error("동기 실패");
          },
        }),
      ).toBe("복호화된 값");
      await new Promise((r) => setTimeout(r, 20));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(unhandled).toEqual([]);
    expect(records().filter((r) => r.msg === AUDIT_FALLBACK)).toHaveLength(2);
  });

  it("권한 검사가 실패하면 비상 기록도 알림도 없다", async () => {
    const { call, store, transport } = wired();
    store.failing = true;
    const denied = new Error("권한 없음");
    await expect(call({ authorize: () => Promise.reject(denied) })).rejects.toBe(denied);
    await new Promise((r) => setTimeout(r, 20));
    expect(transport.attemptCount).toBe(0);
  });

  it("자동 신고의 주소 복호화(주체 SYSTEM)도 같은 알림을 쓴다", async () => {
    const { call, store, transport } = wired();
    store.failing = true;
    const targetId = uuid();
    await call({ entry: { action: "EMERGENCY_CALL_ADDRESS_DECRYPTED", actor: { type: "SYSTEM" }, targetId } });
    await vi.waitFor(() => expect(transport.sent).toHaveLength(1));
    expect(transport.sent[0]).toContain(targetId);
  });
});

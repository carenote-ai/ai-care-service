import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config/index.js";
import { createLogger } from "../logger.js";
import { fakePush } from "../push/fake-push.js";
import {
  createMemoryDedupe,
  createOpsAlerter,
  FakeOpsAlertTransport,
  OPS_ALERT_CATALOG,
  OPS_ALERT_KINDS,
  opsAlertPolicyFromConfig,
  type OpsAlertDedupe,
  type OpsAlertInput,
  type OpsAlertKind,
  type OpsAlertTransport,
} from "./index.js";

// 시간·횟수는 설정 파일의 값을 읽어 기대값을 계산합니다(코드에 3, 2, 5를 직접 쓰지 않습니다).
const config = loadConfig();
const policy = opsAlertPolicyFromConfig(config);

function setup(options: { mode?: ReturnType<typeof fakePush.alwaysSuccess>; dedupe?: OpsAlertDedupe; transport?: OpsAlertTransport } = {}) {
  const lines: string[] = [];
  const logger = createLogger({ service: "worker", write: (line) => void lines.push(line) });
  const fake = new FakeOpsAlertTransport(logger, options.mode ?? fakePush.alwaysSuccess());
  const sleeps: number[] = [];
  const sendOpsAlert = createOpsAlerter({
    transport: options.transport ?? fake,
    dedupe: options.dedupe ?? createMemoryDedupe(),
    logger,
    policy,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
  });
  return { lines, fake, sleeps, sendOpsAlert };
}

const incidentId = randomUUID();
const base: OpsAlertInput = { kind: "PUSH_SEND_FAILED", subjectId: incidentId, messageType: "PUSH_SEND", stage: 1, reason: "FCM_UNAVAILABLE" };

/** 종류마다 형식에 맞는 입력 하나 */
function sampleOf(kind: OpsAlertKind): OpsAlertInput {
  const subject = OPS_ALERT_CATALOG[kind].subject;
  return {
    kind,
    subjectId: subject === "NONE" ? null : randomUUID(),
    messageType: subject === "INCIDENT" ? "ESCALATION_TIMER" : null,
    stage: subject === "INCIDENT" ? 2 : null,
    reason: "SAMPLE_REASON",
  };
}

describe("운영 알림 함수: 중복 방지", () => {
  it("알림은 1번 가고, 같은 중복 방지 키로 다시 부르면 가지 않는다", async () => {
    const { fake, sendOpsAlert } = setup();
    const first = await sendOpsAlert(base);
    const second = await sendOpsAlert(base);
    expect(first).toEqual({ status: "SENT", attempts: 1 });
    expect(second).toEqual({ status: "DUPLICATE" });
    expect(fake.sent).toHaveLength(1);
  });

  it("같은 사건 알림을 동시에 네 번 불러도 1번만 간다", async () => {
    const { fake, sendOpsAlert } = setup();
    const results = await Promise.all([sendOpsAlert(base), sendOpsAlert(base), sendOpsAlert(base), sendOpsAlert(base)]);
    expect(results.filter((r) => r.status === "SENT")).toHaveLength(1);
    expect(results.filter((r) => r.status === "DUPLICATE")).toHaveLength(3);
    expect(fake.sent).toHaveLength(1);
  });

  it("종류·사건·메시지 종류·단계 중 하나라도 다르면 따로 간다", async () => {
    const { fake, sendOpsAlert } = setup();
    await sendOpsAlert(base);
    await sendOpsAlert({ ...base, kind: "DLQ_MESSAGE_HANDLED" });
    await sendOpsAlert({ ...base, subjectId: randomUUID() });
    await sendOpsAlert({ ...base, messageType: "ESCALATION_TIMER" });
    await sendOpsAlert({ ...base, stage: 2 });
    expect(fake.sent).toHaveLength(5);
  });

  it("사유가 달라도 같은 사건·종류·단계면 1번만 간다", async () => {
    const { fake, sendOpsAlert } = setup();
    await sendOpsAlert(base);
    await sendOpsAlert({ ...base, reason: "OTHER_REASON" });
    expect(fake.sent).toHaveLength(1);
  });

  it("구분 값을 붙이면 같은 사건이라도 구분 값마다 1번씩 간다(예: 10분 단위)", async () => {
    const { fake, sendOpsAlert } = setup();
    const audit: OpsAlertInput = { ...sampleOf("AUDIT_EMERGENCY_RECORD"), subjectId: incidentId };
    await sendOpsAlert({ ...audit, discriminator: "BUCKET:100" });
    await sendOpsAlert({ ...audit, discriminator: "BUCKET:100" });
    await sendOpsAlert({ ...audit, discriminator: "BUCKET:101" });
    expect(fake.sent).toHaveLength(2);
  });

  it("중복 방지 저장소를 못 쓰면 알림을 막지 않고 보내며, 로그에 남긴다", async () => {
    const broken: OpsAlertDedupe = { claim: () => Promise.reject(new Error("DB connection refused")) };
    const { fake, lines, sendOpsAlert } = setup({ dedupe: broken });
    expect(await sendOpsAlert(base)).toEqual({ status: "SENT", attempts: 1 });
    expect(fake.sent).toHaveLength(1);
    expect(lines.some((line) => line.includes("중복 방지 저장소"))).toBe(true);
  });
});

describe("운영 알림 내용 형식", () => {
  it("알릴 종류가 명세의 목록과 같다 (F-NTF-05의 18개 + 감지 앱 최소 버전 미달 1개 + 자동 신고 조건 미충족 1개 + 도움 요청 상한 초과 1개)", () => {
    // 최소 버전 미달(DEVICE_APP_VERSION_BELOW_MIN)은 02 F-DEV-06 4번이 Discord로 알리라고 한 것이라 #99가 더했습니다.
    // 도움 요청 상한 초과(HELP_REQUEST_LIMITED)는 03 F-DET-05가 운영에 알리라고 한 것이라 #170이 더했습니다.
    expect(OPS_ALERT_KINDS).toHaveLength(21);
    expect(new Set(OPS_ALERT_KINDS).size).toBe(21);
  });

  it.each(OPS_ALERT_KINDS)("%s: 종류·대상·메시지 종류·단계·사유가 정해진 모양으로 간다", async (kind) => {
    const { fake, sendOpsAlert } = setup();
    const input = sampleOf(kind);
    expect(await sendOpsAlert(input)).toEqual({ status: "SENT", attempts: 1 });
    const entry = OPS_ALERT_CATALOG[kind];
    const lines = (fake.sent[0] ?? "").split("\n");
    expect(lines[0]).toBe(`[운영 알림] ${entry.label}`);
    expect(lines[1]).toBe(`- 종류: ${kind}`);
    const expected = [`- 메시지 종류: ${input.messageType ?? "-"}`, `- 단계: ${input.stage ?? "-"}`, "- 사유: SAMPLE_REASON"];
    if (entry.subject === "NONE") {
      expect(lines.slice(2)).toEqual(expected);
    } else {
      expect(lines[2]).toBe(`- ${entry.subjectLabel}: ${input.subjectId}`);
      expect(lines.slice(3)).toEqual(expected);
    }
  });

  it("기기·대상자·계정 알림은 사건 ID 대신 그 번호만 싣는다", () => {
    expect(OPS_ALERT_CATALOG.DEVICE_OFFLINE_30MIN.subjectLabel).toBe("기기 번호");
    expect(OPS_ALERT_CATALOG.FALL_RECORD_REJECTED.subjectLabel).toBe("기기 번호");
    expect(OPS_ALERT_CATALOG.FALSE_AUTO_CALL_REPEATED.subjectLabel).toBe("대상자 번호");
    expect(OPS_ALERT_CATALOG.BACKUP_CODE_LOGIN.subjectLabel).toBe("계정 번호");
    expect(OPS_ALERT_CATALOG.AUDIT_EMERGENCY_RECORD.subjectLabel).toBe("사건 ID");
  });

  it("모든 알림 줄이 허용한 낱말과 코드뿐이다(이름·주소·전화번호가 들어갈 자리가 없다)", async () => {
    const { fake, sendOpsAlert } = setup();
    for (const kind of OPS_ALERT_KINDS) {
      await sendOpsAlert(sampleOf(kind));
    }
    const allowed = /^(\[운영 알림\] [A-Za-z가-힣 ·()0-9]+|- (종류|사건 ID|기기 번호|대상자 번호|계정 번호|보고서 번호|메시지 종류|단계|사유): [A-Za-z0-9_\-.]+)$/;
    for (const content of fake.sent) {
      for (const line of content.split("\n")) {
        expect(line).toMatch(allowed);
      }
    }
  });

  it("이름·전화번호·주소 같은 값은 받지 않고 알림도 보내지 않는다", async () => {
    const { fake, lines, sendOpsAlert } = setup();
    const bad: unknown[] = [
      { ...base, reason: "홍길동 어르신 낙상" },
      { ...base, reason: "010-1234-5678" },
      { ...base, reason: "서울시 어디구 123" },
      { ...base, subjectId: "홍길동" },
      { ...base, messageType: "홍길동" },
      { ...base, stage: 3 },
      { ...base, name: "홍길동" },
      { ...base, phone: "010-1234-5678" },
      { ...base, address: "서울시" },
      { ...base, discriminator: "010-1234-5678 " },
    ];
    for (const input of bad) {
      expect(await sendOpsAlert(input as OpsAlertInput)).toEqual({ status: "INVALID" });
    }
    expect(fake.sent).toHaveLength(0);
    // 잘못된 입력의 값도 로그에 남기지 않습니다.
    for (const line of lines) {
      expect(line).not.toMatch(/홍길동|010-1234|서울시/);
    }
  });

  it("대상 번호가 필요한 종류에 번호가 없거나, 필요 없는 종류에 번호가 있으면 받지 않는다", async () => {
    const { fake, sendOpsAlert } = setup();
    expect(await sendOpsAlert({ ...base, subjectId: null })).toEqual({ status: "INVALID" });
    expect(await sendOpsAlert({ ...sampleOf("CONFIG_INVALID"), subjectId: randomUUID() })).toEqual({ status: "INVALID" });
    expect(await sendOpsAlert({ ...sampleOf("AUTH_FAILURE_BURST"), subjectId: randomUUID() })).toEqual({ status: "INVALID" });
    expect(await sendOpsAlert({ ...base, kind: "NOT_A_KIND" as OpsAlertKind })).toEqual({ status: "INVALID" });
    expect(fake.sent).toHaveLength(0);
  });

  it("대상 번호가 없어도 되는 종류(DLQ 메시지 처리)는 번호 없이 보낼 수 있다", async () => {
    const { fake, sendOpsAlert } = setup();
    const result = await sendOpsAlert({ kind: "DLQ_MESSAGE_HANDLED", subjectId: null, messageType: "REPORT_GENERATE", stage: null, reason: "DLQ_RECEIVED" });
    expect(result.status).toBe("SENT");
    expect(fake.sent[0]).toContain("- 메시지 종류: REPORT_GENERATE");
    expect(fake.sent[0]).not.toContain("사건 ID");
  });
});

describe("운영 알림 함수: 발송 실패", () => {
  it("실패하면 설정한 횟수까지 설정한 간격으로 다시 보내고, 끝내 실패하면 로그에 남긴다", async () => {
    const { fake, lines, sleeps, sendOpsAlert } = setup({ mode: fakePush.alwaysFail() });
    const result = await sendOpsAlert(base);
    expect(result).toEqual({ status: "FAILED", attempts: config.alert.send_retry_count, reason: "FAKE_FAILURE" });
    expect(fake.attemptCount).toBe(config.alert.send_retry_count);
    expect(sleeps).toEqual(config.alert.send_retry_delays_sec.map((sec) => sec * 1000));
    const failed = lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((rec) => rec.level === "error");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ msg: "운영 알림 발송 실패", kind: "PUSH_SEND_FAILED", incidentId, attempts: config.alert.send_retry_count });
  });

  it("중간에 성공하면 거기서 멈춘다", async () => {
    const { fake, sleeps, sendOpsAlert } = setup({ mode: fakePush.succeedOnNth(2) });
    expect(await sendOpsAlert(base)).toEqual({ status: "SENT", attempts: 2 });
    expect(fake.attemptCount).toBe(2);
    expect(sleeps).toHaveLength(1);
  });

  it("다시 보내도 소용없는 실패(주소 오류·권한 없음)는 바로 멈춘다", async () => {
    const calls: string[] = [];
    const transport: OpsAlertTransport = {
      send: (content) => {
        calls.push(content);
        return Promise.resolve({ ok: false, retryable: false, reason: "HTTP_404" });
      },
    };
    const { sleeps, sendOpsAlert } = setup({ transport });
    expect(await sendOpsAlert(base)).toEqual({ status: "FAILED", attempts: 1, reason: "HTTP_404" });
    expect(calls).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
  });

  it("전달 수단이 예외를 던져도 함수는 던지지 않는다(체인과 보고서 처리가 멈추지 않는다)", async () => {
    const transport: OpsAlertTransport = { send: () => Promise.reject(new Error(`socket hang up ${["https://discord.com", "api", "webhooks", "1", "secret-token"].join("/")}`)) };
    const { lines, sendOpsAlert } = setup({ transport });
    const result = await sendOpsAlert(base);
    expect(result.status).toBe("FAILED");
    // 예외 문구(주소가 들어 있을 수 있음)는 로그에 옮기지 않습니다.
    for (const line of lines) {
      expect(line).not.toContain("secret-token");
      expect(line).not.toContain("discord.com");
    }
  });

  it("알림이 모두 실패해도 부르는 쪽의 다음 처리는 이어진다", async () => {
    const { sendOpsAlert } = setup({ mode: fakePush.alwaysFail() });
    const steps: string[] = [];
    steps.push("119 전환 기록");
    await sendOpsAlert({ ...base, kind: "EMERGENCY_CALL_BY_SEND_FAILURE" });
    steps.push("보고서 처리 계속");
    expect(steps).toEqual(["119 전환 기록", "보고서 처리 계속"]);
  });

  it("실패한 알림의 키는 비우지 않는다(점검 4곳이 번갈아 다시 보내 호출 한도를 소진하지 않게)", async () => {
    const { fake, sendOpsAlert } = setup({ mode: fakePush.alwaysFail() });
    await sendOpsAlert(base);
    const attemptsAfterFirst = fake.attemptCount;
    expect(await sendOpsAlert(base)).toEqual({ status: "DUPLICATE" });
    expect(fake.attemptCount).toBe(attemptsAfterFirst);
  });
});

describe("운영 알림 설정과 로그", () => {
  it("횟수와 간격, 제한시간을 설정 파일에서 읽는다", () => {
    expect(policy).toEqual({
      attempts: config.alert.send_retry_count,
      delaysSec: config.alert.send_retry_delays_sec,
      timeoutSec: config.alert.mock119_timeout_sec,
    });
  });

  it("횟수와 간격이 맞지 않으면 만들 때 실패한다", () => {
    const logger = createLogger({ service: "worker", write: () => undefined });
    const transport = new FakeOpsAlertTransport(logger);
    expect(() => createOpsAlerter({ transport, dedupe: createMemoryDedupe(), logger, policy: { attempts: 3, delaysSec: [2], timeoutSec: 5 } })).toThrow("policy");
  });

  it("보낸 알림은 공통 로거로 종류와 사건 ID만 남기고 traceId를 이어 붙인다", async () => {
    const { lines, sendOpsAlert } = setup();
    await sendOpsAlert({ ...base, traceId: "trace-abc" });
    const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const sent = records.find((rec) => rec.msg === "운영 알림 발송");
    expect(sent).toMatchObject({ traceId: "trace-abc", kind: "PUSH_SEND_FAILED", incidentId, attempts: 1 });
  });
});

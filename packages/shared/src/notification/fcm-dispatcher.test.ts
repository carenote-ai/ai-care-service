import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FcmNotificationData } from "@ai-care/contracts";
import type { DispatchRequest } from "./dispatcher.js";
import { createFcmDevicePush, createFcmDispatcher, type FcmClient, type FcmMessage, type FcmSendOutcome, type FcmTokenStore, type PushTokenOwner } from "./fcm-dispatcher.js";
import { createLogger } from "../logger.js";

// FCM 발송기 시험 (#98 중간발표 범위). 실제 FCM은 부르지 않고 가짜 클라이언트·메모리 토큰 저장소를 씁니다.

const USER = randomUUID();
const INCIDENT = randomUUID();
const config = { fcmTimeoutSec: 5, pushTtlSec: 60 };

function request(overrides: Partial<DispatchRequest> = {}): DispatchRequest {
  return {
    notificationId: randomUUID(),
    type: "INCIDENT_STEP",
    channel: "EMERGENCY",
    step: 1,
    target: "ASSIGNEE",
    userId: USER,
    incidentId: INCIDENT,
    traceId: "trace-1",
    ackToken: "ack-token-value",
    ...overrides,
  };
}

function memoryStore(tokens: string[]): FcmTokenStore & { deleted: string[] } {
  const deleted: string[] = [];
  return {
    deleted,
    listTokens: async () => tokens.filter((t) => !deleted.includes(t)),
    deleteToken: async (_owner, token) => void deleted.push(token),
  };
}

function fakeClient(outcome: (message: FcmMessage, attempt: number) => FcmSendOutcome | Promise<FcmSendOutcome>): FcmClient & { sent: FcmMessage[]; timeouts: number[] } {
  const sent: FcmMessage[] = [];
  const timeouts: number[] = [];
  return {
    sent,
    timeouts,
    async send(message, options) {
      sent.push(message);
      timeouts.push(options.timeoutMs);
      return outcome(message, sent.length);
    },
  };
}

function setup(tokens: string[], client: FcmClient, store = memoryStore(tokens)) {
  const lines: string[] = [];
  const logger = createLogger({ service: "test", write: (line) => lines.push(line) });
  return { dispatcher: createFcmDispatcher({ tokens: store, client, config, logger, now: () => new Date("2026-12-09T00:00:00Z") }), store, lines };
}

describe("FCM 발송기 (#98 중간발표)", () => {
  it("긴급 알림: 데이터에 notificationId·type·channel·incidentId·ackToken만 있고, high·ttl(설정값)이 붙고, collapse_key·notification은 없다", async () => {
    const client = fakeClient(() => ({ ok: true }));
    const { dispatcher } = setup(["tok-1"], client);
    const req = request();

    const result = await dispatcher.dispatch(req);

    expect(result.ok).toBe(true);
    expect(client.sent).toHaveLength(1);
    const message = client.sent[0]!;
    expect(message.token).toBe("tok-1");
    expect(message.data).toEqual({
      notificationId: req.notificationId,
      type: "INCIDENT_STEP",
      channel: "EMERGENCY",
      incidentId: INCIDENT,
      ackToken: "ack-token-value",
    });
    expect(FcmNotificationData.safeParse(message.data).success).toBe(true);
    expect(message.android).toEqual({ priority: "HIGH", ttl: "60s" });
    expect(JSON.stringify(message)).not.toMatch(/collapse|"notification"|title|body|recipientId/);
    expect(Object.values(message.data).every((v) => typeof v === "string")).toBe(true);
    expect(client.timeouts).toEqual([5000]);
  });

  it("ackToken이 없으면 데이터에서 뺀다. 사건이 없으면 incidentId도 뺀다", async () => {
    const client = fakeClient(() => ({ ok: true }));
    const { dispatcher } = setup(["tok-1"], client);
    await dispatcher.dispatch(request({ ackToken: null, incidentId: null }));
    expect(Object.keys(client.sent[0]!.data).sort()).toEqual(["channel", "notificationId", "type"]);
  });

  it("일반 채널은 normal이고 ttl을 두지 않는다", async () => {
    const client = fakeClient(() => ({ ok: true }));
    const { dispatcher } = setup(["tok-1"], client);
    await dispatcher.dispatch(request({ channel: "GENERAL", type: "REPORT_DELIVERED", step: null, incidentId: null }));
    expect(client.sent[0]!.android).toEqual({ priority: "NORMAL" });
  });

  it("한 사용자의 토큰 모두에 보내고, 하나라도 FCM이 받으면 성공이다", async () => {
    const client = fakeClient((m) => (m.token === "tok-b" ? { ok: false, code: "FCM_UNAVAILABLE" } : { ok: true }));
    const { dispatcher } = setup(["tok-a", "tok-b", "tok-c"], client);
    const result = await dispatcher.dispatch(request());
    expect(result.ok).toBe(true);
    expect(client.sent.map((m) => m.token).sort()).toEqual(["tok-a", "tok-b", "tok-c"]);
  });

  it("모든 토큰이 실패하면 실패이고 오류 코드는 대문자 코드뿐이다", async () => {
    const client = fakeClient(() => ({ ok: false, code: "FCM_UNAVAILABLE" }));
    const { dispatcher } = setup(["tok-a", "tok-b"], client);
    const result = await dispatcher.dispatch(request());
    expect(result).toEqual({ ok: false, error: "FCM_UNAVAILABLE" });
  });

  // #562: 명세 F-ESC-04 2번·부록 B 308번 "등록된 푸시 토큰이 없으면 실패"를 따릅니다. 전에는 시연 체인이 멈추지 않게 성공으로 두었습니다.
  it("토큰이 없으면 보내지 않고 실패(UNREGISTERED)로 돌려준다(F-ESC-04 2번)", async () => {
    const client = fakeClient(() => ({ ok: true }));
    const { dispatcher, lines } = setup([], client);
    const result = await dispatcher.dispatch(request());
    expect(result).toEqual({ ok: false, error: "UNREGISTERED" });
    expect(client.sent).toHaveLength(0);
    expect(lines.join("\n")).toContain("토큰이 없어");
  });

  it("사용자도 대상자 폰도 없는 알림은 FCM을 부르지 않고 성공으로 돌려준다", async () => {
    const client = fakeClient(() => ({ ok: true }));
    const { dispatcher } = setup(["tok-a"], client);
    const result = await dispatcher.dispatch(request({ userId: null, recipientDeviceId: null }));
    expect(result.ok).toBe(true);
    expect(client.sent).toHaveLength(0);
  });

  it("대상자 폰으로 가는 알림(#170)은 그 폰의 토큰으로 보내고, 무효 토큰은 그 폰 것만 지운다", async () => {
    const phoneId = randomUUID();
    const owners: unknown[] = [];
    const deletes: unknown[] = [];
    const store: FcmTokenStore = {
      listTokens: async (owner) => {
        owners.push(owner);
        return ["tok-phone", "tok-dead"];
      },
      deleteToken: async (owner, token) => void deletes.push([owner, token]),
    };
    const client = fakeClient((message) => (message.token === "tok-dead" ? { ok: false, code: "UNREGISTERED" } : { ok: true }));
    const { dispatcher } = setup([], client, store as FcmTokenStore & { deleted: string[] });
    const result = await dispatcher.dispatch(request({ userId: null, recipientDeviceId: phoneId, type: "SELF_CHECK", ackToken: null }));
    expect(result.ok).toBe(true);
    expect(owners).toEqual([{ recipientDeviceId: phoneId }]);
    expect(client.sent.map((m) => [m.token, m.data.type, m.android.priority])).toEqual([
      ["tok-phone", "SELF_CHECK", "HIGH"],
      ["tok-dead", "SELF_CHECK", "HIGH"],
    ]);
    expect(deletes).toEqual([[{ recipientDeviceId: phoneId }, "tok-dead"]]);
  });

  it("대상자 폰에 토큰이 없으면 사용자와 같게 실패(UNREGISTERED)다", async () => {
    const client = fakeClient(() => ({ ok: true }));
    const { dispatcher } = setup([], client);
    expect(await dispatcher.dispatch(request({ userId: null, recipientDeviceId: randomUUID(), ackToken: null }))).toEqual({ ok: false, error: "UNREGISTERED" });
  });

  it("무효 토큰(UNREGISTERED) 응답이면 그 토큰만 지운다. 다른 토큰이 받았으면 성공이다", async () => {
    const client = fakeClient((m) => (m.token === "tok-dead" ? { ok: false, code: "UNREGISTERED" } : { ok: true }));
    const { dispatcher, store } = setup(["tok-dead", "tok-live"], client);
    const result = await dispatcher.dispatch(request());
    expect(result.ok).toBe(true);
    expect(store.deleted).toEqual(["tok-dead"]);
  });

  it("모든 토큰이 무효면 지우고 실패(UNREGISTERED)로 돌린다(토큰 없음과 같은 판정, #562)", async () => {
    const client = fakeClient(() => ({ ok: false, code: "UNREGISTERED" }));
    const { dispatcher, store } = setup(["tok-a", "tok-b"], client);
    const result = await dispatcher.dispatch(request());
    expect(store.deleted.sort()).toEqual(["tok-a", "tok-b"]);
    expect(result).toEqual({ ok: false, error: "UNREGISTERED" });
  });

  it("무효 토큰과 일시 오류가 섞여 모두 실패하면 일시 오류 코드를 돌려준다", async () => {
    const client = fakeClient((m) => (m.token === "tok-dead" ? { ok: false, code: "UNREGISTERED" } : { ok: false, code: "FCM_TIMEOUT" }));
    const { dispatcher, store } = setup(["tok-dead", "tok-slow"], client);
    const result = await dispatcher.dispatch(request());
    expect(store.deleted).toEqual(["tok-dead"]);
    expect(result).toEqual({ ok: false, error: "FCM_TIMEOUT" });
  });

  it("토큰 지우기는 받는 사람(userId)과 함께 부른다", async () => {
    const calls: Array<[PushTokenOwner, string]> = [];
    const store = { deleted: [] as string[], listTokens: async () => ["tok-a"], deleteToken: async (owner: PushTokenOwner, token: string) => void calls.push([owner, token]) };
    const client = fakeClient(() => ({ ok: false, code: "UNREGISTERED" }));
    const { dispatcher } = setup([], client, store);
    await dispatcher.dispatch(request());
    expect(calls).toEqual([[{ userId: USER }, "tok-a"]]);
  });

  it("바깥 마감(deadlineAtMs)이 있으면 남은 시간만 제한시간으로 쓰고, 설정값을 넘지 않는다", async () => {
    const client = fakeClient(() => ({ ok: true }));
    const { dispatcher } = setup(["tok-1"], client);
    await dispatcher.dispatch(request({ deadlineAtMs: Date.now() + 1500 }));
    await dispatcher.dispatch(request({ deadlineAtMs: Date.now() + 60_000 }));
    await dispatcher.dispatch(request({ deadlineAtMs: Date.now() - 10 }));
    expect(client.timeouts[0]).toBeGreaterThan(1000);
    expect(client.timeouts[0]).toBeLessThanOrEqual(1500);
    expect(client.timeouts[1]).toBe(5000);
    expect(client.timeouts[2]).toBe(1);
  });

  it("일시 오류(타임아웃·서버 오류) 응답이면 토큰을 지우지 않는다", async () => {
    const client = fakeClient(() => ({ ok: false, code: "FCM_TIMEOUT" }));
    const { dispatcher, store } = setup(["tok-a"], client);
    const result = await dispatcher.dispatch(request());
    expect(store.deleted).toEqual([]);
    expect(result).toEqual({ ok: false, error: "FCM_TIMEOUT" });
  });

  it("클라이언트가 던져도 발송 실패로 돌려주고 던지지 않는다", async () => {
    const client: FcmClient = {
      send: async () => {
        throw new Error("boom tok-secret");
      },
    };
    const { dispatcher, lines } = setup(["tok-secret"], client);
    const result = await dispatcher.dispatch(request());
    expect(result).toEqual({ ok: false, error: "FCM_ERROR" });
    expect(lines.join("\n")).not.toContain("tok-secret");
  });

  it("로그와 결과 어디에도 토큰·ackToken 값이 없다", async () => {
    const client = fakeClient((m) => (m.token === "tok-dead-value" ? { ok: false, code: "UNREGISTERED" } : { ok: true }));
    const { dispatcher, lines } = setup(["tok-dead-value", "tok-live-value"], client);
    const result = await dispatcher.dispatch(request());
    const all = lines.join("\n") + JSON.stringify(result);
    expect(all).not.toContain("tok-dead-value");
    expect(all).not.toContain("tok-live-value");
    expect(all).not.toContain("ack-token-value");
  });
});

describe("일반 채널과 감지 폰 발송 (#98)", () => {
  const target = { reportId: randomUUID(), visitLogId: randomUUID(), recipientId: randomUUID() };

  it("일반 채널은 눌렀을 때 열 대상 ID를 싣고, normal이며 ttl이 없다", async () => {
    const client = fakeClient(() => ({ ok: true }));
    const { dispatcher } = setup(["t1"], client);
    await dispatcher.dispatch(request({ type: "REPORT_PENDING", channel: "GENERAL", step: null, incidentId: null, ackToken: null, ...target }));
    expect(client.sent[0]!.data).toMatchObject({ type: "REPORT_PENDING", channel: "GENERAL", ...target });
    expect(client.sent[0]!.android).toEqual({ priority: "NORMAL" });
  });

  it("긴급 채널에는 recipientId를 싣지 않는다(보안 확인 전)", async () => {
    const client = fakeClient(() => ({ ok: true }));
    const { dispatcher } = setup(["t1"], client);
    await dispatcher.dispatch(request(target));
    expect(Object.keys(client.sent[0]!.data)).not.toContain("recipientId");
  });

  it("감지 폰에는 command만 high로 보내고, FCM이 거절하면 실패로 돌려준다", async () => {
    const client = fakeClient((_message, attempt) => (attempt === 1 ? { ok: true } : { ok: false, code: "UNREGISTERED" }));
    const push = createFcmDevicePush({ client, fcmTimeoutSec: config.fcmTimeoutSec });
    const message = { token: "device-token", data: { command: "CHECK_STATE" } };
    expect(await push.send(message)).toMatchObject({ ok: true });
    expect(client.sent[0]).toEqual({ ...message, android: { priority: "HIGH" } });
    expect(await push.send(message)).toEqual({ ok: false, error: "UNREGISTERED" });
  });
});

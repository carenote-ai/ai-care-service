import { POSE_LANDMARKS } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config/load.js";
import { createLogger } from "../logger.js";
import { parseBusMessage, REALTIME_CHANNEL } from "./bus.js";
import { createIncidentUpdatedNotifier } from "./incident-updated.js";
import { decideIncidentModeKeep, type ModeKeepCondition } from "./incident-mode.js";
import { createMemoryRedisHub, reconnectOnReadonly } from "./redis.js";
import {
  advanceDeviceRecheckSeq,
  countRecheckRejection,
  endRecheckJudgment,
  judgmentKey,
  latestFrameKey,
  movementOf,
  MOVEMENT_WINDOW_SEC,
  readIncidentJudgment,
  readLatestFrame,
  readRecheckCameras,
  recordFrameForJudgment,
  SKELETON_TTL_SEC,
  startRecheckJudgment,
  markRecheckVerified,
  storeLatestFrame,
  type FrameInput,
} from "./skeleton-store.js";

const config = loadConfig();
const hold = config.alert.recovery_hold_sec;
const logger = createLogger({ service: "test", write: () => undefined });
const INCIDENT = "11111111-1111-4111-8111-111111111111";
const DEVICE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const DEVICE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

/** 두 엉덩이만 (x, y)에 있는 관절 33개 */
function landmarks(x: number, y: number) {
  return POSE_LANDMARKS.map((name): [number, number, number] =>
    name === "LEFT_HIP" || name === "RIGHT_HIP" ? [x, y, 0.9] : [0.5, 0.5, 0.9],
  );
}

function frame(overrides: Partial<FrameInput> = {}): FrameInput {
  return {
    incidentId: INCIDENT,
    deviceId: DEVICE_A,
    posture: "LYING",
    lm: landmarks(0.5, 0.5),
    recheckRequestId: null,
    seq: 0,
    receivedAtMs: 0,
    ...overrides,
  };
}

describe("카메라별 최신 프레임 (Redis)", () => {
  it("카메라마다 따로 두고, 보관 시간은 10분이며 10분 뒤 사라진다", async () => {
    let now = 1_000_000;
    const hub = createMemoryRedisHub({ now: () => now });
    const redis = hub.client();
    await storeLatestFrame(redis, frame({ deviceId: DEVICE_A, receivedAtMs: now }));
    await storeLatestFrame(redis, frame({ deviceId: DEVICE_B, posture: "SITTING", receivedAtMs: now }));

    expect(hub.ttlSec(latestFrameKey(DEVICE_A))).toBe(SKELETON_TTL_SEC);
    expect((await readLatestFrame(redis, DEVICE_A))?.posture).toBe("LYING");
    expect((await readLatestFrame(redis, DEVICE_B))?.posture).toBe("SITTING");

    now += SKELETON_TTL_SEC * 1000 - 1;
    expect(await readLatestFrame(redis, DEVICE_A)).not.toBeNull();
    now += 1;
    expect(await readLatestFrame(redis, DEVICE_A)).toBeNull();
    expect(await readLatestFrame(redis, DEVICE_B)).toBeNull();
  });

  it("새 프레임이 오면 보관 시간을 다시 10분으로 잡는다", async () => {
    let now = 0;
    const hub = createMemoryRedisHub({ now: () => now });
    const redis = hub.client();
    await storeLatestFrame(redis, frame({ receivedAtMs: now }));
    now += (SKELETON_TTL_SEC - 1) * 1000;
    await storeLatestFrame(redis, frame({ receivedAtMs: now, seq: 1 }));
    now += (SKELETON_TTL_SEC - 1) * 1000;
    expect((await readLatestFrame(redis, DEVICE_A))?.seq).toBe(1);
  });
});

describe("사건별 판정 자료", () => {
  it("마지막 프레임 시각과 최근 30초 이동량을 갱신하고 30초 밖 움직임은 뺀다", async () => {
    let now = 100_000;
    const hub = createMemoryRedisHub({ now: () => now });
    const redis = hub.client();
    await recordFrameForJudgment(redis, frame({ lm: landmarks(0.1, 0.1), receivedAtMs: now }), { recoveryHoldSec: hold, frameGapSec: config.alert.unobserved_frame_gap_sec });
    now += 1000;
    await recordFrameForJudgment(redis, frame({ lm: landmarks(0.4, 0.5), receivedAtMs: now }), { recoveryHoldSec: hold, frameGapSec: config.alert.unobserved_frame_gap_sec });

    const judgment = await readIncidentJudgment(redis, INCIDENT, now);
    expect(judgment.lastFrameAt?.getTime()).toBe(now);
    expect(judgment.movement30s).toBe(0.5); // (0.3, 0.4)의 길이
    expect(hub.ttlSec(judgmentKey(INCIDENT))).toBe(SKELETON_TTL_SEC);

    now += MOVEMENT_WINDOW_SEC * 1000;
    expect((await readIncidentJudgment(redis, INCIDENT, now)).movement30s).toBe(0);
  });

  it("앉음·섬이 recovery_hold_sec 이상 이어져야 회복이고, 누우면 다시 아니다", async () => {
    let now = 0;
    const redis = createMemoryRedisHub({ now: () => now }).client();
    const send = (posture: FrameInput["posture"]) => recordFrameForJudgment(redis, frame({ posture, receivedAtMs: now }), { recoveryHoldSec: hold, frameGapSec: config.alert.unobserved_frame_gap_sec });

    await send("LYING");
    now += 1000;
    await send("SITTING");
    expect((await readIncidentJudgment(redis, INCIDENT, now)).isRecovered).toBe(false);
    now += hold * 1000 - 1;
    await send("SIT_OR_STAND");
    expect((await readIncidentJudgment(redis, INCIDENT, now)).isRecovered).toBe(false);
    now += 1;
    await send("STANDING");
    expect((await readIncidentJudgment(redis, INCIDENT, now)).isRecovered).toBe(true);
    now += 1000;
    await send("LYING");
    expect((await readIncidentJudgment(redis, INCIDENT, now)).isRecovered).toBe(false);
  });

  it("선 자세만 recovery_hold_sec 이상 이어지면 isStandingRecovered다. 앉음은 세지 않는다(시연 묶음 재확인, 부록 B 340번)", async () => {
    let now = 0;
    const redis = createMemoryRedisHub({ now: () => now }).client();
    const send = (posture: FrameInput["posture"]) => recordFrameForJudgment(redis, frame({ posture, receivedAtMs: now }), { recoveryHoldSec: hold, frameGapSec: config.alert.unobserved_frame_gap_sec });
    const standing = async () => (await readRecheckCameras(redis, INCIDENT)).cameras[0]!.isStandingRecovered;

    await send("SITTING");
    now += hold * 1000;
    await send("SITTING");
    expect(await standing()).toBe(false);
    await send("STANDING");
    now += hold * 1000 - 1;
    await send("STANDING");
    expect(await standing()).toBe(false);
    now += 1;
    await send("STANDING");
    expect(await standing()).toBe(true);
    now += 1000;
    await send("SITTING");
    expect(await standing()).toBe(false);
  });

  it("카메라 둘이 동시에 써도 서로의 기록을 덮어쓰지 않는다", async () => {
    const redis = createMemoryRedisHub().client();
    await Promise.all([
      recordFrameForJudgment(redis, frame({ deviceId: DEVICE_A, receivedAtMs: 1000 }), { recoveryHoldSec: hold, frameGapSec: config.alert.unobserved_frame_gap_sec }),
      recordFrameForJudgment(redis, frame({ deviceId: DEVICE_B, receivedAtMs: 2000, lm: landmarks(0.9, 0.9) }), { recoveryHoldSec: hold, frameGapSec: config.alert.unobserved_frame_gap_sec }),
    ]);
    expect((await readIncidentJudgment(redis, INCIDENT, 2000)).lastFrameAt?.getTime()).toBe(2000);
    expect(Object.keys(await redis.hgetall(judgmentKey(INCIDENT)))).toEqual(["device:" + DEVICE_A, "device:" + DEVICE_B]);
  });

  it("재확인 중에는 검사를 통과한 지금 요청의 좌표로만 회복을 센다", async () => {
    let now = 0;
    const redis = createMemoryRedisHub({ now: () => now }).client();
    const send = (input: Partial<FrameInput>) => recordFrameForJudgment(redis, frame({ receivedAtMs: now, ...input }), { recoveryHoldSec: hold, frameGapSec: config.alert.unobserved_frame_gap_sec });

    // 재확인 전에 이미 오래 앉아 있었다고 보낸 프레임
    await send({ posture: "SITTING" });
    now += hold * 1000 + 1000;
    await send({ posture: "SITTING" });
    expect((await readIncidentJudgment(redis, INCIDENT, now)).isRecovered).toBe(true);

    await startRecheckJudgment(redis, INCIDENT, "req-1");
    let judgment = await readIncidentJudgment(redis, INCIDENT, now);
    expect(judgment).toMatchObject({ isRecovered: false, recheckRequestId: "req-1", isUndeterminable: true });

    // 검사를 통과한 좌표(요청 번호 포함)는 처음부터 다시 셉니다
    await send({ posture: "SITTING", recheckRequestId: "req-1", seq: 1 });
    await markRecheckVerified(redis, INCIDENT, "req-1");
    now += hold * 1000;
    await send({ posture: "SITTING", recheckRequestId: "req-1", seq: 2 });
    judgment = await readIncidentJudgment(redis, INCIDENT, now);
    expect(judgment).toMatchObject({ isRecovered: true, isUndeterminable: false });

    // 다른 요청 번호의 검증 표시는 지금 요청을 바꾸지 않습니다
    await startRecheckJudgment(redis, INCIDENT, "req-2");
    await markRecheckVerified(redis, INCIDENT, "req-1");
    expect(await readIncidentJudgment(redis, INCIDENT, now)).toMatchObject({ recheckRequestId: "req-2", isUndeterminable: true, isRecovered: false });

    await endRecheckJudgment(redis, INCIDENT);
    expect(await readIncidentJudgment(redis, INCIDENT, now)).toMatchObject({ recheckRequestId: null, isUndeterminable: false });
  });

  it("같은 폰의 거부 횟수를 센다", async () => {
    const redis = createMemoryRedisHub().client();
    expect(await countRecheckRejection(redis, INCIDENT, DEVICE_A)).toBe(1);
    expect(await countRecheckRejection(redis, INCIDENT, DEVICE_A)).toBe(2);
    expect(await countRecheckRejection(redis, INCIDENT, DEVICE_B)).toBe(1);
    // 동시에 세어도 놓치지 않는다(한 번에 올림)
    const counts = await Promise.all([1, 2, 3].map(() => countRecheckRejection(redis, INCIDENT, DEVICE_B)));
    expect([...counts].sort()).toEqual([2, 3, 4]);
  });

  it("재확인 순번은 요청 번호마다, 카메라마다 따로 늘어나야 한다", async () => {
    const now = 0;
    const hub = createMemoryRedisHub({ now: () => now });
    const redis = hub.client();
    const seq = (deviceId: string, value: number, recheckRequestId = "request-1") =>
      advanceDeviceRecheckSeq(redis, { incidentId: INCIDENT, recheckRequestId, deviceId, seq: value });
    expect(await seq(DEVICE_A, 1)).toBe(true);
    expect(await seq(DEVICE_B, 1)).toBe(true); // 다른 카메라는 자기 순번으로 셈
    expect(await seq(DEVICE_A, 1)).toBe(false); // 같은 순번(다시 보내기)
    expect(await seq(DEVICE_A, 0)).toBe(false); // 줄어든 순번
    expect(await seq(DEVICE_A, 2)).toBe(true);
    expect(await seq(DEVICE_A, 1, "request-2")).toBe(true); // 새 요청 번호는 처음부터
    // 동시에 같은 순번이 와도 하나만 통과
    const results = await Promise.all([5, 5, 5].map((value) => seq(DEVICE_B, value)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(hub.ttlSec(judgmentKey(INCIDENT))).toBe(SKELETON_TTL_SEC);
    // 판정 자료에는 섞이지 않음
    expect(await readIncidentJudgment(redis, INCIDENT, now)).toMatchObject({ lastFrameAt: null, movement30s: 0 });
  });

  it("움직임이 없거나 좌표가 없으면 이동량은 0", () => {
    expect(movementOf([], 0)).toBe(0);
    expect(movementOf([[0, 0.5, 0.5]], 0)).toBe(0);
  });
});

describe("메모리 Redis 가짜", () => {
  it("같은 허브의 클라이언트끼리 pub/sub을 하고, 구독을 끝내면 받지 않는다", async () => {
    const hub = createMemoryRedisHub();
    const a = hub.client();
    const b = hub.client();
    const got: string[] = [];
    const stop = await b.subscribe("c", (m) => got.push(m));
    await a.publish("c", "1");
    await Promise.resolve();
    expect(got).toEqual(["1"]);
    await stop();
    await a.publish("c", "2");
    await Promise.resolve();
    expect(got).toEqual(["1"]);
  });
});

describe("사건 갱신 알림 함수", () => {
  it("버스 채널에 사건 정보와 권한 확인용 대상자 ID를 싣는다. 화면으로 나갈 payload에는 개인정보가 없다", async () => {
    const hub = createMemoryRedisHub();
    const received: string[] = [];
    await hub.client().subscribe(REALTIME_CHANNEL, (m) => received.push(m));
    const notify = createIncidentUpdatedNotifier({ redis: hub.client(), logger });
    const recipientId = "22222222-2222-4222-8222-222222222222";
    await notify({ incidentId: INCIDENT, recipientId, status: "NOTIFYING_1ST", step: 1, isNew: true, updatedAt: new Date("2026-12-08T00:00:00Z"), traceId: "t" });
    await Promise.resolve();

    const message = parseBusMessage(received[0]!);
    expect(message?.kind).toBe("INCIDENT_UPDATED");
    if (message?.kind !== "INCIDENT_UPDATED") throw new Error("종류");
    expect(message.recipientId).toBe(recipientId);
    expect(Object.keys(message.payload).sort()).toEqual(["incidentId", "isNew", "status", "step", "updatedAt"]);
  });

  it("Redis가 실패해도 던지지 않는다", async () => {
    const redis = createMemoryRedisHub().client();
    redis.publish = async () => {
      throw new Error("끊김");
    };
    const notify = createIncidentUpdatedNotifier({ redis, logger });
    await expect(
      notify({ incidentId: INCIDENT, recipientId: INCIDENT, status: "NOTIFYING_1ST", step: 1, isNew: false, updatedAt: new Date(), traceId: "t" }),
    ).resolves.toBeUndefined();
  });

  it("알 수 없는 버스 메시지는 버린다", () => {
    expect(parseBusMessage("{")).toBeNull();
    expect(parseBusMessage(JSON.stringify({ kind: "NOPE" }))).toBeNull();
  });
});

describe("사건 모드 유지 판정 함수", () => {
  const incident = { id: INCIDENT, recipientId: INCIDENT, status: "RESOLVED" };
  const conditions = (on: ModeKeepCondition[]) => ({
    evaluate: async () => ({
      CHAIN: on.includes("CHAIN"),
      LIVE_VIEW: on.includes("LIVE_VIEW"),
      RESPONSE: on.includes("RESPONSE"),
      DISPATCH_CHECK: on.includes("DISPATCH_CHECK"),
      CLOSE_CHECK: on.includes("CLOSE_CHECK"),
    }),
  });

  it("다섯 조건 가운데 하나라도 남아 있으면 유지하고, 남은 조건을 알려 준다", async () => {
    for (const reason of ["CHAIN", "LIVE_VIEW", "RESPONSE", "DISPATCH_CHECK", "CLOSE_CHECK"] as const) {
      expect(await decideIncidentModeKeep(conditions([reason]), incident, new Date())).toEqual({ keep: true, reasons: [reason] });
    }
  });

  it("모두 끝났으면 유지하지 않는다", async () => {
    expect(await decideIncidentModeKeep(conditions([]), incident, new Date())).toEqual({ keep: false, reasons: [] });
  });
});

describe("ElastiCache 장애 조치 뒤 다시 접속 (reconnectOnReadonly)", () => {
  it("READONLY 오류면 다시 접속하고 실패한 명령을 다시 보낸다", () => {
    expect(reconnectOnReadonly(new Error("READONLY You can't write against a read only replica."))).toBe(2);
  });

  it("그 밖의 오류는 다시 접속하지 않는다", () => {
    expect(reconnectOnReadonly(new Error("NOAUTH Authentication required."))).toBe(false);
    expect(reconnectOnReadonly(new Error("ERR unknown command"))).toBe(false);
  });
});

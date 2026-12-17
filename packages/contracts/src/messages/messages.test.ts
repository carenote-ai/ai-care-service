import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { without } from "../test-helpers.js";
import { DeviceEvent, DeviceEventType, FallDetectedPayload, ShadowFallRecordPayload } from "./device-events.js";
import { FcmNotificationData } from "./fcm.js";
import { LANDMARK_COUNT, POSE_LANDMARKS, SKELETON_SCHEMA_VERSION, SkeletonClip } from "./skeleton.js";
import { idempotencyKey, MESSAGE_VERSIONS, MessageType, PushSendMessage, QueueMessage } from "./sqs.js";
import { WsMessage, WsMessageType } from "./websocket.js";

const id = () => randomUUID();
const at = "2026-12-08T14:32:10+09:00";
const lm = Array.from({ length: LANDMARK_COUNT }, () => [0.5, 0.5, 0.9]);
const clip = { fps: 15, startAt: at, frames: [{ t: 0, posture: "STANDING", lm }] };

describe("좌표 형식 (skeleton.ts)", () => {
  it("관절은 33개이고 이름이 겹치지 않는다", () => {
    expect(LANDMARK_COUNT).toBe(33);
    expect(new Set(POSE_LANDMARKS).size).toBe(33);
  });

  it("관절 수가 다르거나 좌표가 0~1 밖이면 거부한다", () => {
    expect(SkeletonClip.safeParse(clip).success).toBe(true);
    expect(SkeletonClip.safeParse({ ...clip, frames: [{ t: 0, posture: "STANDING", lm: lm.slice(1) }] }).success).toBe(false);
    expect(SkeletonClip.safeParse({ ...clip, frames: [{ t: 0, posture: "STANDING", lm: [[1.2, 0, 0], ...lm.slice(1)] }] }).success).toBe(false);
  });

  it("옛 형식(schemaVersion·landmarkModel 없음)도 읽는다", () => {
    expect(SkeletonClip.parse(clip).schemaVersion).toBeUndefined();
  });

  describe("클립 형식 버전 2 (#817)", () => {
    const lmWithZ = Array.from({ length: LANDMARK_COUNT }, (_, i) => [0.5, 0.5, i % 2 === 0 ? -1.37 : 1.2, 0.9]);
    const withLm = (schemaVersion: number | undefined, joints: number[][]) => ({ ...clip, schemaVersion, frames: [{ t: 0, posture: "STANDING", lm: joints }] });

    it("지금 버전은 2이고, 관절 [x, y, z, 신뢰도]를 z가 음수이거나 1보다 커도 값 그대로 읽는다", () => {
      expect(SKELETON_SCHEMA_VERSION).toBe(2);
      expect(SkeletonClip.parse(withLm(2, lmWithZ)).frames[0]!.lm).toEqual(lmWithZ);
    });

    it("버전 1 클립([x, y, 신뢰도])도 계속 읽는다", () => {
      expect(SkeletonClip.safeParse(withLm(1, lm)).success).toBe(true);
    });

    it("x·y·신뢰도는 버전 2에서도 0~1 밖이면 거부한다", () => {
      for (const bad of [[1.2, 0.5, 0, 0.9], [0.5, -0.1, 0, 0.9], [0.5, 0.5, 0, 1.1]]) {
        expect(SkeletonClip.safeParse(withLm(2, [bad, ...lmWithZ.slice(1)])).success, String(bad)).toBe(false);
      }
    });

    it("관절 값의 개수가 버전과 다르거나 한 프레임에 섞이면 거부한다", () => {
      expect(SkeletonClip.safeParse(withLm(2, lm)).success).toBe(false);
      expect(SkeletonClip.safeParse(withLm(1, lmWithZ)).success).toBe(false);
      expect(SkeletonClip.safeParse(withLm(undefined, lmWithZ)).success).toBe(false);
      expect(SkeletonClip.safeParse(withLm(2, [...lm.slice(0, 1), ...lmWithZ.slice(1)])).success).toBe(false);
    });

    it("실시간 좌표(SKELETON_FRAME)에는 z를 받지 않는다", () => {
      const message = (joints: number[][]) => ({
        type: "SKELETON_FRAME",
        ts: at,
        traceId: id(),
        payload: { incidentId: id(), deviceId: id(), posture: "LYING", lm: joints, recheckRequestId: null, seq: 0 },
      });
      expect(WsMessage.safeParse(message(lm)).success).toBe(true);
      expect(WsMessage.safeParse(message(lmWithZ)).success).toBe(false);
    });
  });
});

describe("기기 이벤트", () => {
  const envelope = { eventId: id(), occurredAt: at, sentAt: at, configVersion: "2026-12-01.1" };

  it("HELP_REQUESTED는 없다 (도움 요청은 POST /help-requests)", () => {
    expect(DeviceEventType.options).not.toContain("HELP_REQUESTED");
    expect(DeviceEvent.safeParse({ ...envelope, type: "HELP_REQUESTED", payload: {} }).success).toBe(false);
  });

  it("FALL_DETECTED를 읽고, 모르는 키는 남겨 둔다", () => {
    const event = {
      ...envelope,
      type: "FALL_DETECTED",
      futureField: 1,
      payload: {
        confirmedAt: at,
        score: 82,
        features: { hipDropSpeed: 1.8, torsoAngleChangeDeg: 78, torsoAngleChangeSec: 1.2, boxRatioFlipped: true, stillSec: 31 },
        clip,
      },
    };
    const parsed = DeviceEvent.parse(event);
    expect(parsed.type).toBe("FALL_DETECTED");
    expect(parsed).toHaveProperty("futureField", 1);
  });

  describe("섀도 낙상 모델 결과 (shadowModel)", () => {
    const payload = {
      confirmedAt: at,
      score: 82,
      features: { hipDropSpeed: 1.8, torsoAngleChangeDeg: 78, torsoAngleChangeSec: 1.2, boxRatioFlipped: true, stillSec: 31 },
      clip,
    };
    const parse = (extra: Record<string, unknown>) => FallDetectedPayload.parse({ ...payload, ...extra });

    it("필드가 없는 이벤트는 그대로 통과하고 필드가 생기지 않는다", () => {
      expect(parse({})).not.toHaveProperty("shadowModel");
    });

    it("점수가 있는 것과 못 낸 것(null)을 읽는다", () => {
      for (const shadowModel of [
        { version: "3f9c0a1b7d2e", score: 0.87 },
        { version: "3f9c0a1b7d2e", score: null },
        { version: null, score: null },
      ]) {
        expect(parse({ shadowModel }).shadowModel).toEqual(shadowModel);
      }
    });

    it("형식이 어긋나면 그 필드만 버리고 낙상 이벤트는 통과한다", () => {
      for (const shadowModel of [{ version: "3f9c0a1b7d2e", score: 1.2 }, { score: 0.5 }, { version: "", score: 0.5 }, "0.87", null]) {
        const parsed = parse({ shadowModel });
        expect(parsed.shadowModel).toBeUndefined();
        expect(parsed.score).toBe(82);
      }
    });
  });

  describe("섀도 낙상 기록 전용 메시지 (SHADOW_FALL_RECORD)", () => {
    const payload = { exceededAt: at, shadowModel: { version: "3f9c0a1b7d2e", score: 0.71 } };
    const record = (extra: Record<string, unknown> = {}, p: Record<string, unknown> = payload) => ({ ...envelope, type: "SHADOW_FALL_RECORD", payload: p, ...extra });

    it("기존 네 형식과 새 형식이 모두 이벤트 종류에 있다", () => {
      expect(DeviceEventType.options).toEqual(["FALL_DETECTED", "LYING_DETECTED", "HEARTBEAT", "ACTIVITY_BATCH", "SHADOW_FALL_RECORD"]);
    });

    it("점수·시각·모델 버전만 있는 메시지를 읽는다", () => {
      const parsed = DeviceEvent.parse(record());
      expect(parsed.type).toBe("SHADOW_FALL_RECORD");
      expect(parsed.payload).toEqual(payload);
    });

    it("기존 네 형식은 그대로 통과한다", () => {
      const lying = { ...envelope, type: "LYING_DETECTED", payload: { rule: "FLOOR", lyingSince: at, stillSec: 600, clip } };
      const fall = {
        ...envelope,
        type: "FALL_DETECTED",
        payload: { confirmedAt: at, score: 82, features: { hipDropSpeed: 1.8, torsoAngleChangeDeg: 78, torsoAngleChangeSec: 1.2, boxRatioFlipped: true, stillSec: 31 }, clip },
      };
      for (const event of [lying, fall]) expect(DeviceEvent.safeParse(event).success).toBe(true);
    });

    it("좌표 클립·특징값·의심 점수는 싣지 않는다: 보내도 파싱 결과에서 버려진다", () => {
      const withExtras = { ...payload, clip, features: { hipDropSpeed: 1 }, score: 90, confirmedAt: at };
      const parsed = ShadowFallRecordPayload.parse(withExtras);
      expect(parsed).toEqual(payload);
      for (const key of ["clip", "features", "score", "confirmedAt"]) expect(parsed).not.toHaveProperty(key);
      expect(DeviceEvent.parse(record({}, withExtras)).payload).toEqual(payload);
    });

    it("점수가 없거나 0~1 밖이거나 모델 버전이 없거나 시각이 없으면 거부한다", () => {
      const bad = [
        { exceededAt: at },
        { exceededAt: at, shadowModel: { version: "3f9c0a1b7d2e", score: null } },
        { exceededAt: at, shadowModel: { version: null, score: 0.7 } },
        { exceededAt: at, shadowModel: { version: "", score: 0.7 } },
        { exceededAt: at, shadowModel: { version: "3f9c0a1b7d2e", score: 1.2 } },
        { exceededAt: at, shadowModel: { version: "3f9c0a1b7d2e", score: -0.1 } },
        { shadowModel: payload.shadowModel },
        { exceededAt: "어제", shadowModel: payload.shadowModel },
      ];
      for (const p of bad) expect(DeviceEvent.safeParse(record({}, p)).success, JSON.stringify(p)).toBe(false);
    });

    it("공통 봉투(eventId·sentAt)가 없으면 거부한다", () => {
      expect(DeviceEvent.safeParse(record({ eventId: undefined })).success).toBe(false);
      expect(DeviceEvent.safeParse(record({ sentAt: undefined })).success).toBe(false);
    });
  });

  it("공통 봉투에 sentAt·configVersion이 없으면 거부한다", () => {
    expect(DeviceEvent.safeParse({ ...without(envelope, "sentAt"), type: "LYING_DETECTED", payload: { rule: "FLOOR", lyingSince: at, stillSec: 600, clip } }).success).toBe(false);
  });

  it("HEARTBEAT의 fcmToken은 선택이다", () => {
    const payload = {
      batteryPct: 80,
      isCharging: true,
      temperatureC: 31.5,
      appVersion: "0.1.0",
      actualFps: 14.8,
      isCameraOk: true,
      isWsConnected: true,
      lastMotionAt: null,
      isTooDark: false,
      deviceTime: at,
      pendingEventCount: 0,
    };
    expect(DeviceEvent.safeParse({ ...envelope, type: "HEARTBEAT", payload }).success).toBe(true);
    expect(DeviceEvent.safeParse({ ...envelope, type: "HEARTBEAT", payload: { ...payload, pendingEventCount: -1 } }).success).toBe(false);
  });
});

describe("SQS 메시지", () => {
  const base = { messageId: id(), version: 1, traceId: "trace-1234", incidentId: id(), createdAt: at };

  it("모든 종류에 버전이 있다", () => {
    expect(Object.keys(MESSAGE_VERSIONS).sort()).toEqual([...MessageType.options].sort());
  });

  it("중복 방지 키에 메시지 종류가 들어간다", () => {
    const incidentId = "i-1";
    expect(idempotencyKey.pushSend("n-1")).toBe("PUSH_SEND:n-1");
    expect(idempotencyKey.escalationTimer(incidentId, 1, "READ")).toBe("ESCALATION_TIMER:i-1:1:READ");
    expect(idempotencyKey.escalationTimer(incidentId, 2, "CALL_HOLD")).toBe("ESCALATION_TIMER:i-1:2:CALL_HOLD");
    expect(idempotencyKey.reportGenerateDaily("r-1", "2026-12-07", 1)).toBe("REPORT_GENERATE:DAILY:r-1:2026-12-07:1");
    expect(idempotencyKey.reportIndex("rp-1", 2, "INTERNAL", null)).toBe("REPORT_INDEX:rp-1:2:INTERNAL:-");
    expect(idempotencyKey.reportIndex("rp-1", 2, "GUARDIAN", "g-1")).toBe("REPORT_INDEX:rp-1:2:GUARDIAN:g-1");
  });

  it("PUSH_SEND의 step은 1·2·null만 받는다", () => {
    const notificationId = id();
    const message = (step: unknown) => ({
      ...base,
      type: "PUSH_SEND",
      idempotencyKey: idempotencyKey.pushSend(notificationId),
      payload: { notificationId, step, target: "ASSIGNEE" },
    });
    expect(PushSendMessage.safeParse(message(1)).success).toBe(true);
    expect(PushSendMessage.safeParse(message(null)).success).toBe(true);
    expect(PushSendMessage.safeParse(message(3)).success).toBe(false);
  });

  it("ESCALATION_TIMER의 phase는 EscalationPhase만 받는다", () => {
    const incidentId = id();
    const message = (phase: string) => ({
      ...base,
      incidentId,
      type: "ESCALATION_TIMER",
      idempotencyKey: `ESCALATION_TIMER:${incidentId}:1:${phase}`,
      payload: { step: 1, phase, seq: 0, dueAt: at },
    });
    expect(QueueMessage.safeParse(message("HELP_GRACE")).success).toBe(true);
    expect(QueueMessage.safeParse(message("REALERT")).success).toBe(false);
  });

  it("REPORT_GENERATE는 일일과 사건 두 모양을 읽는다", () => {
    const daily = { reportType: "DAILY", recipientId: id(), date: "2026-12-07", revision: 1 };
    const incident = { reportType: "INCIDENT", incidentId: id(), revision: 1 };
    for (const payload of [daily, incident]) {
      expect(QueueMessage.safeParse({ ...base, type: "REPORT_GENERATE", idempotencyKey: "k", payload }).success).toBe(true);
    }
  });
});

describe("WebSocket 메시지", () => {
  const ws = (type: string, payload: unknown) => ({ type, ts: at, traceId: "trace-1234", payload });

  it("규약 7-2의 종류가 모두 있다", () => {
    expect(WsMessageType.options).toEqual(
      expect.arrayContaining(["AUTH", "AUTH_RESULT", "INCIDENT_MODE_START", "INCIDENT_MODE_STOP", "SUBSCRIBE", "UNSUBSCRIBE", "LIVE_CLOSED", "RECHECK_REQUEST"]),
    );
  });

  it("SKELETON_FRAME은 recheckRequestId·seq를 싣는다", () => {
    const payload = { incidentId: id(), deviceId: id(), posture: "LYING", lm, recheckRequestId: id(), seq: 3 };
    expect(WsMessage.safeParse(ws("SKELETON_FRAME", payload)).success).toBe(true);
    expect(WsMessage.safeParse(ws("SKELETON_FRAME", without(payload, "seq"))).success).toBe(false);
  });

  it("INCIDENT_UPDATED는 isNew를 싣는다", () => {
    const payload = { incidentId: id(), status: "NOTIFYING_1ST", step: 1, isNew: true, updatedAt: at };
    expect(WsMessage.safeParse(ws("INCIDENT_UPDATED", payload)).success).toBe(true);
    expect(WsMessage.safeParse(ws("INCIDENT_UPDATED", { ...payload, status: "DETECTED" })).success).toBe(false);
  });
});

describe("FCM 데이터", () => {
  it("이름·주소 같은 키 없이 알림 데이터를 읽는다", () => {
    const data = { notificationId: id(), type: "INCIDENT_STEP", channel: "EMERGENCY", ackToken: "k3", incidentId: id(), recipientId: id() };
    expect(FcmNotificationData.safeParse(data).success).toBe(true);
    expect(FcmNotificationData.safeParse({ ...data, type: "INCIDENT_REALERT" }).success).toBe(false);
  });
});

import { DeviceEvent, LANDMARK_COUNT, Landmarks, POSE_LANDMARKS, SkeletonClip } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { buildFallClip, buildFallEvent, buildHeartbeatEvent, buildLyingEvent } from "./events.js";
import { blendSkeleton, skeletonOf, toLandmarks, type PoseKind } from "./pose.js";
import { parseEventResponse } from "./api.js";
import { realtimeUrl } from "./realtime.js";

const now = new Date("2026-12-11T10:00:00+09:00");
const index = (name: (typeof POSE_LANDMARKS)[number]) => POSE_LANDMARKS.indexOf(name);

describe("관절 좌표", () => {
  it.each<PoseKind>(["STANDING", "SITTING", "LYING"])("%s: 계약의 관절 33개(0~1 범위)를 정해진 순서로 만든다", (kind) => {
    const lm = toLandmarks(skeletonOf(kind));
    expect(lm).toHaveLength(LANDMARK_COUNT);
    expect(Landmarks.safeParse(lm).success).toBe(true);
  });

  it("서 있을 때는 머리가 엉덩이보다 위, 누워 있을 때는 머리와 엉덩이가 비슷한 높이", () => {
    const standing = toLandmarks(skeletonOf("STANDING"));
    const lying = toLandmarks(skeletonOf("LYING"));
    expect(standing[index("NOSE")]![1]).toBeLessThan(standing[index("LEFT_HIP")]![1] - 0.3);
    expect(Math.abs(lying[index("NOSE")]![1] - lying[index("LEFT_HIP")]![1])).toBeLessThan(0.05);
  });

  it("숨쉬기는 엉덩이를 움직이지 않는다(서버의 이동량은 엉덩이 중심으로 셈)", () => {
    const still = toLandmarks(skeletonOf("LYING"));
    const breathing = toLandmarks(skeletonOf("LYING"), { breath: 0.002 });
    for (const name of ["LEFT_HIP", "RIGHT_HIP"] as const) {
      expect(breathing[index(name)]).toEqual(still[index(name)]);
    }
    expect(breathing[index("LEFT_SHOULDER")]).not.toEqual(still[index("LEFT_SHOULDER")]);
  });

  it("누운 모양에서 앉은 모양으로 섞으면 엉덩이가 올라간다", () => {
    const lying = skeletonOf("LYING");
    const sitting = skeletonOf("SITTING");
    const hipY = (t: number) => toLandmarks(blendSkeleton(lying, sitting, t))[index("LEFT_HIP")]![1];
    expect(hipY(1)).toBeLessThan(hipY(0.5));
    expect(hipY(0.5)).toBeLessThan(hipY(0));
  });
});

describe("낙상 이벤트", () => {
  it("계약의 DeviceEvent 형식이고 테스트 표시는 싣지 않는다", () => {
    const event = buildFallEvent({ now });
    expect(DeviceEvent.safeParse(event).success).toBe(true);
    expect(event.type).toBe("FALL_DETECTED");
    expect(Object.keys(event).sort()).toEqual(["configVersion", "eventId", "occurredAt", "payload", "sentAt", "type"]);
  });

  it("보낸 시각과 확정 시각이 같아 늦게 도착한 기록이 아니다", () => {
    const event = buildFallEvent({ now });
    expect(event.sentAt).toBe(event.payload.confirmedAt);
  });

  it("직전 10초 좌표: 프레임 수·시간 순서·마지막 자세가 서버의 정합성 검사를 통과하는 모양이다", () => {
    const clip = buildFallClip(new Date(now.getTime() - 10_000));
    expect(clip.frames.length).toBeGreaterThanOrEqual((clip.fps * 10) / 2);
    expect(clip.frames.every((frame, i) => i === 0 || frame.t > clip.frames[i - 1]!.t)).toBe(true);
    expect(clip.frames.at(-1)!.t).toBeLessThanOrEqual(11_000);
    expect(clip.frames.at(-1)!.posture).toBe("LYING");
    expect(clip.frames[0]!.posture).toBe("STANDING");
  });

  it("클립은 형식 버전 2(관절 4개 값 `[x, y, z, 신뢰도]`)이고 15fps라 섀도 판정이 건너뛰지 않는다(#922)", () => {
    for (const clip of [buildFallClip(new Date(now.getTime() - 10_000)), buildLyingEvent({ now, rule: "FLOOR" }).payload.clip]) {
      expect(clip.schemaVersion).toBe(2);
      expect(clip.fps).toBe(15);
      expect(clip.frames).toHaveLength(150);
      expect(clip.frames.every((frame) => Number.isInteger(frame.t) && frame.lm.length === 33 && frame.lm.every((joint) => joint.length === 4))).toBe(true);
      expect(SkeletonClip.safeParse(clip).success).toBe(true);
    }
  });

  it("z는 0~1로 묶이지 않아 음수가 나오고, 서 있을 때와 누웠을 때 값이 다르다(#922)", () => {
    const clip = buildFallClip(new Date(now.getTime() - 10_000));
    const zOf = (frame: (typeof clip.frames)[number]) => frame.lm.map((joint) => joint[2]!);
    expect(Math.min(...zOf(clip.frames[0]!))).toBeLessThan(0);
    expect(zOf(clip.frames[0]!)).not.toEqual(zOf(clip.frames.at(-1)!));
  });

  it("이벤트마다 새 이벤트 ID를 쓰고, 정하면 그 값을 쓴다", () => {
    expect(buildFallEvent({ now }).eventId).not.toBe(buildFallEvent({ now }).eventId);
    expect(buildFallEvent({ now, eventId: "11111111-1111-4111-8111-111111111111" }).eventId).toBe("11111111-1111-4111-8111-111111111111");
  });
});

describe("heartbeat 이벤트", () => {
  it("정상 값: 카메라 정상, 어둡지 않음, 충전 중", () => {
    const event = buildHeartbeatEvent({ now, isWsConnected: true });
    expect(DeviceEvent.safeParse(event).success).toBe(true);
    expect(event.payload).toMatchObject({ isCameraOk: true, isTooDark: false, isCharging: true, isWsConnected: true, pendingEventCount: 0, deviceTime: now.toISOString() });
  });
});

describe("서버 응답 읽기", () => {
  it("낙상 접수 응답(201)에서 사건 ID를 읽는다", () => {
    const result = parseEventResponse(201, JSON.stringify({ data: { incidentId: "i1", merged: false, incidentMode: true }, meta: {} }));
    expect(result).toEqual({ status: 201, isOk: true, incident: { incidentId: "i1", merged: false, incidentMode: true }, errorCode: null });
  });

  it("실패 응답에서 오류 코드만 읽는다", () => {
    expect(parseEventResponse(409, JSON.stringify({ error: { code: "EVENT_TOO_OLD", message: "m" } }))).toEqual({ status: 409, isOk: false, incident: null, errorCode: "EVENT_TOO_OLD" });
  });

  it("JSON이 아닌 응답도 상태만 돌려준다", () => {
    expect(parseEventResponse(502, "<html>")).toEqual({ status: 502, isOk: false, incident: null, errorCode: null });
  });
});

describe("실시간 주소", () => {
  it("http는 ws, https는 wss로 바꾸고 토큰을 주소에 넣지 않는다", () => {
    expect(realtimeUrl("http://localhost:3000")).toBe("ws://localhost:3000/api/v1/realtime");
    expect(realtimeUrl("https://api.example.com/")).toBe("wss://api.example.com/api/v1/realtime");
    expect(realtimeUrl("http://localhost:3000?token=x")).not.toContain("token");
  });
});

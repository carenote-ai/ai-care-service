import { IncidentClip } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { toPlayerClip } from "./ClipPlayer.js";

const clip = (schemaVersion: number | undefined, joint: number[]) =>
  IncidentClip.parse({
    deviceId: "11111111-1111-4111-8111-111111111111",
    label: "거실",
    isDetected: true,
    fps: 15,
    startAt: "2026-12-16T05:00:00Z",
    frames: [{ t: 0, posture: "STANDING", lm: Array.from({ length: 33 }, () => joint) }],
    ...(schemaVersion ? { schemaVersion } : {}),
  });

describe("클립 재생 좌표", () => {
  it("버전 2는 z를 빼고 네 번째 값을 신뢰도로 쓴다", () => {
    expect(toPlayerClip(clip(2, [0.4, 0.6, -0.8, 0.9])).frames[0]!.lm[0]).toEqual([0.4, 0.6, 0.9]);
  });

  it("버전 1과 버전이 없는 클립은 세 번째 값을 신뢰도로 쓴다", () => {
    expect(toPlayerClip(clip(1, [0.4, 0.6, 0.9])).frames[0]!.lm[0]).toEqual([0.4, 0.6, 0.9]);
    expect(toPlayerClip(clip(undefined, [0.4, 0.6, 0.9])).frames[0]!.lm[0]).toEqual([0.4, 0.6, 0.9]);
  });
});

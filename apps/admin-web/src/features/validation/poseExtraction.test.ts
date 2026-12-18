import { LANDMARK_COUNT, TEST_ANALYSIS_MAX_FRAMES } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { ExtractionError, extractFrames, plannedFrames, toClipLandmarks, type DetectedPose } from "./poseExtraction.js";

// 영상 요소를 가짜로 만들어 좌표 추출 흐름을 확인합니다(jsdom은 영상을 못 돌림). 시험용 가상 값입니다.
function fakeVideo(durationSec: number, width = 640, height = 480): HTMLVideoElement {
  const listeners = new Map<string, () => void>();
  const video = {
    videoWidth: width,
    videoHeight: height,
    duration: durationSec,
    addEventListener: (name: string, fn: () => void) => listeners.set(name, fn),
    removeEventListener: (name: string) => listeners.delete(name),
  } as unknown as HTMLVideoElement;
  Object.defineProperty(video, "currentTime", { set: () => queueMicrotask(() => listeners.get("seeked")?.()), get: () => 0 });
  return video;
}

const pose = (x = 0.5, c = 0.9): DetectedPose => Array.from({ length: LANDMARK_COUNT }, () => [x, 0.5, -0.1, c] as const);

describe("좌표 추출", () => {
  it("설정의 프레임 수 간격으로 영상을 돌며 t(밀리초)와 좌표를 모은다", async () => {
    const times: number[] = [];
    const result = await extractFrames(fakeVideo(1), (_v, t) => (times.push(t), pose()), { sampleFps: 5 });
    expect(times).toEqual([0, 200, 400, 600, 800]);
    expect(result.frames.map((f) => f.t)).toEqual(times);
    expect(result.imageWidth).toBe(640);
    expect(result.skippedFrames).toBe(0);
  });

  it("사람이 안 보인 프레임은 건너뛰고 몇 개인지 센다", async () => {
    let i = 0;
    const result = await extractFrames(fakeVideo(1), () => (i++ % 2 === 0 ? pose() : null), { sampleFps: 5 });
    expect(result.frames).toHaveLength(3);
    expect(result.skippedFrames).toBe(2);
  });

  it("사람을 한 번도 못 찾으면 NO_PERSON이다", async () => {
    await expect(extractFrames(fakeVideo(1), () => null, { sampleFps: 5 })).rejects.toMatchObject({ code: "NO_PERSON" });
  });

  it("서버 상한을 넘는 길이면 시작 전에 TOO_MANY_FRAMES로 알린다", async () => {
    const sampleFps = 10;
    const duration = (TEST_ANALYSIS_MAX_FRAMES + 1) / sampleFps;
    expect(plannedFrames(duration, sampleFps)).toBeGreaterThan(TEST_ANALYSIS_MAX_FRAMES);
    await expect(extractFrames(fakeVideo(duration), () => pose(), { sampleFps })).rejects.toMatchObject({ code: "TOO_MANY_FRAMES" });
  });

  it("영상 크기를 모르면 NO_VIDEO_SIZE이다", async () => {
    await expect(extractFrames(fakeVideo(1, 0, 0), () => pose(), { sampleFps: 5 })).rejects.toBeInstanceOf(ExtractionError);
  });

  it("멈추면 ABORTED로 끝난다", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(extractFrames(fakeVideo(1), () => pose(), { sampleFps: 5, signal: controller.signal })).rejects.toMatchObject({ code: "ABORTED" });
  });

  it("좌표와 신뢰도는 0~1로 자르고 z는 그대로 둔다(서버 계약)", () => {
    const [first] = toClipLandmarks([[1.2, -0.1, -0.5, 1.4], ...pose()!.slice(1)] as NonNullable<DetectedPose>);
    expect(first).toEqual([1, 0, -0.5, 1]);
  });
});

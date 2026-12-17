import { describe, expect, it } from "vitest";
import type { LiveFrame } from "../../realtime/index.js";
import { applyFrame, cameraLabel, lastReceivedText, liveMode, type LiveCamera } from "./skeletonView.js";

const A = "40000000-0000-4000-8000-000000000001";
const B = "40000000-0000-4000-8000-000000000002";
const frame = (deviceId: string): LiveFrame => ({ incidentId: "20000000-0000-4000-8000-000000000001", deviceId, posture: "LYING", lm: null, recheckRequestId: null, seq: 1 });

describe("카메라별 마지막 좌표", () => {
  it("처음 받은 순서로 번호를 매기고, 같은 카메라의 새 좌표는 자리를 바꾸지 않고 덮어쓴다", () => {
    let cameras: LiveCamera[] = [];
    cameras = applyFrame(cameras, frame(A), 1000);
    cameras = applyFrame(cameras, frame(B), 2000);
    cameras = applyFrame(cameras, frame(A), 3000);
    expect(cameras.map((c) => [c.deviceId, c.order, c.receivedAtMs])).toEqual([
      [A, 1, 3000],
      [B, 2, 2000],
    ]);
  });

  it("카메라 이름이 있으면 그것을, 없으면 받은 순서로 '카메라 n'을 쓴다", () => {
    expect(cameraLabel({ deviceId: A, order: 2 }, new Map([[A, "거실"]]))).toBe("거실");
    expect(cameraLabel({ deviceId: B, order: 2 }, new Map([[A, "거실"]]))).toBe("카메라 2");
    expect(cameraLabel({ deviceId: B, order: 1 }, undefined)).toBe("카메라 1");
  });

  it("'마지막 수신 n초 전'은 내림이고, 시계가 어긋나도 음수가 되지 않는다", () => {
    expect(lastReceivedText(10_000, 12_900)).toBe("마지막 수신 2초 전");
    expect(lastReceivedText(10_000, 9_000)).toBe("마지막 수신 0초 전");
  });
});

describe("영상 끊김 시 스켈레톤 전환 (F-LIVE-04)", () => {
  it("영상이 없으면 처음부터 스켈레톤만 보인다", () => {
    expect(liveMode({ status: "NONE" }, 0, 5)).toBe("SKELETON_ONLY");
  });

  it("끊긴 지 5초가 안 되면 영상, 5초 이상이면 스켈레톤으로 바뀐다", () => {
    expect(liveMode({ status: "DISCONNECTED", sinceMs: 10_000 }, 14_999, 5)).toBe("VIDEO");
    expect(liveMode({ status: "DISCONNECTED", sinceMs: 10_000 }, 15_000, 5)).toBe("FALLBACK");
  });

  it("영상이 돌아오면 다시 영상이다", () => {
    expect(liveMode({ status: "CONNECTED" }, 99_000, 5)).toBe("VIDEO");
  });
});

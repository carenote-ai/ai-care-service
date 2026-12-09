import { ActivityBatchPayload, DeviceEvent } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { buildActivityBuckets, recentHourStarts, runActivityBatches, type ActivityProfileName } from "./activity.js";
import type { ApiClient, EventResult } from "./api.js";
import { buildActivityBatchEvent } from "./events.js";
import { ACTIVITY_SEED_DEVICES } from "./seed-devices.js";

// 활동 요약 보내기 (#380). 보내는 형식이 contracts와 맞는지, 값이 고정인지 봅니다.

const now = new Date("2026-12-09T14:25:00+09:00");
const PROFILES: ActivityProfileName[] = ["bedroom", "livingRoom", "mixed"];

describe("활동 요약 칸", () => {
  it.each(PROFILES)("%s: 1분 단위 60칸이고 칸마다 네 자세의 초를 합하면 60초다", (profile) => {
    const buckets = buildActivityBuckets(profile);
    expect(buckets).toHaveLength(60);
    for (const bucket of buckets) {
      expect(bucket.standingSec + bucket.sittingSec + bucket.lyingSec + bucket.absentSec).toBe(60);
      expect(bucket.activityIndex).toBeGreaterThanOrEqual(0);
      expect(bucket.activityIndex).toBeLessThanOrEqual(1);
    }
  });

  it("값이 고정이라 몇 번을 만들어도 같다", () => {
    expect(buildActivityBuckets("bedroom")).toEqual(buildActivityBuckets("bedroom"));
  });

  it("mixed 모양에는 서 있음·앉음·누움·화면에 없음이 모두 있다", () => {
    const sum = (key: "standingSec" | "sittingSec" | "lyingSec" | "absentSec") => buildActivityBuckets("mixed").reduce((total, bucket) => total + bucket[key], 0);
    expect([sum("standingSec"), sum("sittingSec"), sum("lyingSec"), sum("absentSec")].every((value) => value > 0)).toBe(true);
  });

  it("시드 두 카메라를 합치면 네 자세가 모두 있고, 같은 1분을 두 카메라가 보는 칸이 있다", () => {
    const [bedroom, living] = ACTIVITY_SEED_DEVICES.map((device) => buildActivityBuckets(device.profile));
    const visible = (b: { standingSec: number; sittingSec: number; lyingSec: number }) => b.standingSec + b.sittingSec + b.lyingSec;
    expect(bedroom!.some((b, i) => visible(b) > 0 && visible(living![i]!) > 0)).toBe(true);
    expect(ACTIVITY_SEED_DEVICES.map((device) => device.label)).toEqual(["안방", "거실"]);
  });
});

describe("활동 요약 이벤트", () => {
  it("계약의 DeviceEvent(ACTIVITY_BATCH) 형식을 통과하고 관절 좌표·영상 필드가 없다", () => {
    const event = buildActivityBatchEvent({ now, hourStart: new Date("2026-12-09T13:00:00+09:00"), buckets: buildActivityBuckets("mixed") });
    expect(DeviceEvent.safeParse(event).success).toBe(true);
    expect(ActivityBatchPayload.safeParse(event.payload).success).toBe(true);
    expect(event.type).toBe("ACTIVITY_BATCH");
    expect(Object.keys(event.payload).sort()).toEqual(["buckets", "cancelledFallCandidates", "hourStart"]);
    expect(Object.keys(event.payload.buckets[0]!).sort()).toEqual(["absentSec", "activityIndex", "lyingSec", "sittingSec", "standingSec"]);
    expect(JSON.stringify(event)).not.toMatch(/"lm"|frames|video/);
  });
});

describe("보낼 시각", () => {
  it("지금 시각 바로 앞의 끝난 1시간부터 거슬러 정각으로, 오래된 것부터", () => {
    expect(recentHourStarts(now, 3).map((d) => d.toISOString())).toEqual(["2026-12-09T02:00:00.000Z", "2026-12-09T03:00:00.000Z", "2026-12-09T04:00:00.000Z"]);
  });
});

describe("runActivityBatches", () => {
  function fakeApi(statuses: number[]) {
    const posted: DeviceEvent[] = [];
    const api = {
      eventsUrl: "x",
      postEvent: async (event: DeviceEvent): Promise<EventResult> => {
        posted.push(event);
        const status = statuses[posted.length - 1] ?? 201;
        return { status, isOk: status < 300, incident: null, errorCode: status < 300 ? null : "SERVICE_NOT_READY" };
      },
      getDeviceState: async () => {
        throw new Error("쓰지 않음");
      },
    } as unknown as ApiClient;
    return { api, posted };
  }

  it("기기마다 시간 수만큼 보내고, 이미 받은 묶음(200)도 성공으로 센다", async () => {
    const a = fakeApi([201, 200]);
    const b = fakeApi([201, 503]);
    const lines: string[] = [];
    const result = await runActivityBatches(
      { clock: { now: () => now }, log: (line) => lines.push(line) },
      [
        { label: "안방", api: a.api, profile: "bedroom" },
        { label: "거실", api: b.api, profile: "livingRoom" },
      ],
      { hours: 2 },
    );
    expect(result).toEqual({ sent: 3, failed: 1 });
    expect(a.posted.map((event) => (event.type === "ACTIVITY_BATCH" ? event.payload.hourStart : null))).toEqual(["2026-12-09T03:00:00.000Z", "2026-12-09T04:00:00.000Z"]);
    expect(lines.some((line) => line.includes("이미 받은 묶음"))).toBe(true);
    expect(lines.some((line) => line.includes("SERVICE_NOT_READY"))).toBe(true);
  });
});

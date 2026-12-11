import { POSE_LANDMARKS, type Landmarks } from "@ai-care/contracts";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../config/load.js";
import { createLogger } from "../logger.js";
import { FakePushSender } from "../push/fake-push.js";
import { createMemoryRedisHub } from "../realtime/redis.js";
import { recordFrameForJudgment, startRecheckJudgment } from "../realtime/skeleton-store.js";
import { createRecheckRequester } from "./recheck.js";

// 재확인 판정의 "받은 지 10초"는 좌표를 받은 시각과 같은 시계(Redis 서버 시각)로 잽니다(#105 독립 검토 minor 6번).
// 판정하는 서버(워커)의 시계가 좌표를 받은 서버(API)와 달라도 결과가 바뀌지 않아야 합니다.

const config = loadConfig();
const logger = createLogger({ service: "test", write: () => undefined });
const lying = POSE_LANDMARKS.map(() => [0.5, 0.85, 0.9]) as Landmarks;

describe("재확인 판정의 시계", () => {
  it("시각을 따로 넘기지 않으면 Redis 서버 시각으로 판정한다(판정 서버의 시계를 쓰지 않음)", async () => {
    // Redis 시계를 판정 서버(Date.now)와 하루 어긋나게 둡니다.
    let redisNowMs = Date.now() - 86_400_000;
    const redis = createMemoryRedisHub({ now: () => redisNowMs }).client();
    const requester = createRecheckRequester({ db: {} as never, redis, push: new FakePushSender(logger), config, logger });
    const incidentId = "00000000-0000-4000-8000-000000000001";
    const requestId = "00000000-0000-4000-8000-000000000002";
    await startRecheckJudgment(redis, incidentId, requestId);
    await recordFrameForJudgment(
      redis,
      { incidentId, deviceId: "00000000-0000-4000-8000-000000000003", posture: "LYING", lm: lying, recheckRequestId: requestId, seq: 1, receivedAtMs: await redis.time() },
      { recoveryHoldSec: config.alert.recovery_hold_sec, frameGapSec: config.alert.unobserved_frame_gap_sec },
    );

    // 받은 지 5초: 판정 서버 시계로는 하루가 지났어도 위험 지속
    redisNowMs += 5_000;
    expect(await requester.judge({ incidentId, recheckRequestId: requestId })).toEqual({ result: "DANGER_PERSISTS", reason: "NOT_UPRIGHT" });

    // 받은 지 recheck_stale_sec 넘게 지남: 판정 불가
    redisNowMs += config.alert.recheck_stale_sec * 1000;
    expect(await requester.judge({ incidentId, recheckRequestId: requestId })).toEqual({ result: "UNKNOWN", reason: "STALE" });
  });
});

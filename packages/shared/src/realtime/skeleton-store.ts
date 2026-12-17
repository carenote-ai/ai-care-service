import { POSE_LANDMARKS, type Landmarks, type Posture, type PostureSummary } from "@ai-care/contracts";
import type { RedisLike } from "./redis.js";

// 사건 모드의 좌표를 Redis에 두는 방법 (명세 03 F-DET-07 2·3번, 이슈 #101).
// 좌표를 DB에 쌓지 않습니다. 모든 키는 10분 뒤 사라집니다.
//
// 1) 카메라(기기)별 최신 프레임   `skeleton:latest:{deviceId}`
// 2) 사건별 판정 자료(#105 재확인이 읽음)   해시 `incident:{incidentId}:judgment`
//    - `device:{deviceId}` 카메라별 마지막 프레임 시각, 회복 여부, 최근 30초 이동 좌표
//    - `recheck`           진행 중인 재확인 요청의 번호와 검사를 통과한 좌표가 왔는지
//    - `reject:{deviceId}` 같은 폰의 거부 횟수
//    - `seq:{recheckRequestId}:{deviceId}` 재확인 요청마다, 카메라마다 마지막으로 받은 순번
//    - `summary:{deviceId}` 카메라마다 마지막으로 받은 자세 요약(F-ESC-11, #177). 실시간 좌표가 끊겼을 때 재확인의 두 번째 자료
// 시각은 서버가 받은 시각입니다(기기 시계를 믿지 않음).

/** 최신 프레임과 판정 자료의 보관 시간. 명세 F-DET-07 2번(인프라 3.9)의 10분. 설정 키가 없어 상수로 둡니다(PR 본문에 적음). */
export const SKELETON_TTL_SEC = 10 * 60;
/** "최근 30초 이동량"의 시간 구간. 명세 F-DET-07 3번. 설정 키가 없어 상수로 둡니다. */
export const MOVEMENT_WINDOW_SEC = 30;

export const latestFrameKey = (deviceId: string) => `skeleton:latest:${deviceId}`;
export const judgmentKey = (incidentId: string) => `incident:${incidentId}:judgment`;

export interface FrameInput {
  incidentId: string;
  deviceId: string;
  posture: Posture | PostureSummary;
  lm: Landmarks | null;
  /** 재확인 중이고 검사를 통과한 좌표만 번호를 싣습니다. 아니면 null */
  recheckRequestId: string | null;
  seq: number;
  /** 서버가 받은 시각(ms) */
  receivedAtMs: number;
}

export interface LatestFrame {
  incidentId: string;
  deviceId: string;
  posture: Posture | PostureSummary;
  lm: Landmarks | null;
  recheckRequestId: string | null;
  seq: number;
  receivedAt: string;
}

/** 앉음·섬. 이 자세가 `alert.recovery_hold_sec` 이상 이어지면 회복으로 봅니다(명세 F-ESC-03). */
const UPRIGHT = new Set<string>(["STANDING", "SITTING", "SIT_OR_STAND"]);

const HIP_INDEXES = [POSE_LANDMARKS.indexOf("LEFT_HIP"), POSE_LANDMARKS.indexOf("RIGHT_HIP")] as const;

interface DeviceRecord {
  lastFrameAtMs: number;
  /** 좌표가 끊기지 않고(`alert.unobserved_frame_gap_sec` 안) 이어서 들어오기 시작한 시각. #129 전에 쌓인 기록에는 없습니다. */
  streakSinceMs?: number;
  uprightSinceMs: number | null;
  isRecovered: boolean;
  /** 선 자세(`STANDING`)가 이어지기 시작한 시각. 시연 묶음의 재확인(앉음은 회복이 아님)에 씁니다. 이 칸 전에 쌓인 기록에는 없습니다. */
  standingSinceMs?: number | null;
  /** 선 자세가 `alert.recovery_hold_sec` 이상 이어짐. 시연 묶음(`sit`)의 재확인은 이것만 회복으로 봅니다(부록 B 340번). */
  isStandingRecovered?: boolean;
  /** 이 기록을 만든 프레임들이 따른 재확인 요청 번호. 번호가 바뀌면 회복 계산을 처음부터 합니다. */
  requestId: string | null;
  /** 마지막 프레임의 자세. 재확인 판정(#105)이 가림(`UNKNOWN`·`NOT_VISIBLE`)을 가려내는 데 씁니다. #105 전에 쌓인 기록에는 없습니다. */
  lastPosture?: Posture | PostureSummary;
  /** [받은 시각 ms, 엉덩이 중심 x, y] */
  samples: Array<[number, number, number]>;
}

interface RecheckRecord {
  requestId: string;
  /** 바로 앞 요청 번호. 새 요청을 낸 직후 오가던 앞 번호의 좌표를 다시 거부해 요청을 또 내지 않으려고 둡니다. */
  previousRequestId?: string | null;
  /** 검사를 통과한 좌표가 한 번이라도 왔는지. 아니면 재확인 결과는 "판정 불가" */
  hasVerifiedFrame: boolean;
}

function parse<T>(raw: string | null | undefined): T | null {
  if (!raw) {
    return null;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** 두 엉덩이 관절의 가운데. 좌표가 없으면 null */
function hipCenter(lm: Landmarks | null): [number, number] | null {
  if (!lm) {
    return null;
  }
  const [left, right] = [lm[HIP_INDEXES[0]], lm[HIP_INDEXES[1]]];
  return left && right ? [(left[0] + right[0]) / 2, (left[1] + right[1]) / 2] : null;
}

/** 움직인 거리의 합(화면 크기를 1로 본 비율). 시간 구간 밖 표본은 뺍니다. */
export function movementOf(samples: ReadonlyArray<readonly [number, number, number]>, nowMs: number): number {
  const from = nowMs - MOVEMENT_WINDOW_SEC * 1000;
  const inWindow = samples.filter((s) => s[0] >= from && s[0] <= nowMs);
  let total = 0;
  for (let i = 1; i < inWindow.length; i += 1) {
    total += Math.hypot(inWindow[i]![1] - inWindow[i - 1]![1], inWindow[i]![2] - inWindow[i - 1]![2]);
  }
  return Math.round(total * 1000) / 1000;
}

/** 카메라별 최신 프레임을 둡니다. 새 프레임마다 보관 시간을 10분으로 다시 잡습니다. */
export async function storeLatestFrame(redis: RedisLike, frame: FrameInput): Promise<void> {
  const value: LatestFrame = {
    incidentId: frame.incidentId,
    deviceId: frame.deviceId,
    posture: frame.posture,
    lm: frame.lm,
    recheckRequestId: frame.recheckRequestId,
    seq: frame.seq,
    receivedAt: new Date(frame.receivedAtMs).toISOString(),
  };
  await redis.set(latestFrameKey(frame.deviceId), JSON.stringify(value), { exSec: SKELETON_TTL_SEC });
}

export async function readLatestFrame(redis: RedisLike, deviceId: string): Promise<LatestFrame | null> {
  return parse<LatestFrame>(await redis.get(latestFrameKey(deviceId)));
}

/** 사건별 판정 자료를 갱신합니다. 카메라마다 자기 필드만 쓰므로 여러 카메라가 동시에 보내도 서로 덮어쓰지 않습니다. */
export async function recordFrameForJudgment(
  redis: RedisLike,
  frame: FrameInput,
  options: {
    recoveryHoldSec: number;
    /**
     * 좌표가 "이어서 들어온다"고 보는 프레임 사이 최대 간격(초, `alert.unobserved_frame_gap_sec`). 이보다 길게 끊기면 이어진 시작 시각을 새로 잡습니다.
     * "상태를 볼 수 없음"의 풀림(좌표가 `alert.unobserved_release_sec` 이상 다시 들어옴, F-ESC-10 4번, #129)에 씁니다.
     */
    frameGapSec: number;
  },
): Promise<void> {
  const key = judgmentKey(frame.incidentId);
  const field = `device:${frame.deviceId}`;
  const previous = parse<DeviceRecord>(await redis.hget(key, field));
  const record: DeviceRecord = previous ?? { lastFrameAtMs: 0, uprightSinceMs: null, isRecovered: false, requestId: null, samples: [] };

  if (record.requestId !== frame.recheckRequestId) {
    // 검사를 통과하지 못한 좌표로 쌓은 회복 계산을 새 요청에 이어 쓰지 않습니다(명세: 검사 통과 전에는 회복으로 판정하지 않음).
    record.requestId = frame.recheckRequestId;
    record.uprightSinceMs = null;
    record.isRecovered = false;
    record.standingSinceMs = null;
    record.isStandingRecovered = false;
  }
  if (frame.posture === "STANDING") {
    record.standingSinceMs ??= frame.receivedAtMs;
    record.isStandingRecovered = frame.receivedAtMs - record.standingSinceMs >= options.recoveryHoldSec * 1000;
  } else {
    record.standingSinceMs = null;
    record.isStandingRecovered = false;
  }
  if (UPRIGHT.has(frame.posture)) {
    record.uprightSinceMs ??= frame.receivedAtMs;
    record.isRecovered = frame.receivedAtMs - record.uprightSinceMs >= options.recoveryHoldSec * 1000;
  } else {
    record.uprightSinceMs = null;
    record.isRecovered = false;
  }
  const hip = hipCenter(frame.lm);
  if (hip) {
    record.samples.push([frame.receivedAtMs, Math.round(hip[0] * 1000) / 1000, Math.round(hip[1] * 1000) / 1000]);
  }
  const from = frame.receivedAtMs - MOVEMENT_WINDOW_SEC * 1000;
  record.samples = record.samples.filter((s) => s[0] >= from);
  const isContinued = previous !== null && previous.streakSinceMs !== undefined && frame.receivedAtMs - previous.lastFrameAtMs <= options.frameGapSec * 1000;
  record.streakSinceMs = isContinued ? previous.streakSinceMs : frame.receivedAtMs;
  record.lastFrameAtMs = frame.receivedAtMs;
  record.lastPosture = frame.posture;

  await redis.hset(key, field, JSON.stringify(record));
  await redis.expire(key, SKELETON_TTL_SEC);
}

export interface IncidentJudgment {
  /** 마지막 프레임을 받은 시각. 한 번도 없으면 null */
  lastFrameAt: Date | null;
  /** 카메라 가운데 가장 많이 움직인 값(최근 30초, 화면 크기 비율) */
  movement30s: number;
  /** 감지 뒤 회복했는지. 재확인 중이면 검사를 통과한 지금 요청의 좌표로만 셉니다. */
  isRecovered: boolean;
  /** 진행 중인 재확인 요청 번호. 없으면 null */
  recheckRequestId: string | null;
  /** 재확인 중인데 검사를 통과한 좌표가 아직 없음 → 재확인 결과는 "판정 불가" */
  isUndeterminable: boolean;
}

export async function readIncidentJudgment(redis: RedisLike, incidentId: string, nowMs: number): Promise<IncidentJudgment> {
  const hash = await redis.hgetall(judgmentKey(incidentId));
  const recheck = parse<RecheckRecord>(hash.recheck);
  let lastFrameAtMs = 0;
  let movement = 0;
  let isRecovered = false;
  for (const [field, raw] of Object.entries(hash)) {
    if (!field.startsWith("device:")) {
      // `recheck`, `reject:*`, `seq:*`는 판정 자료가 아닙니다.
      continue;
    }
    const record = parse<DeviceRecord>(raw);
    if (!record) {
      continue;
    }
    lastFrameAtMs = Math.max(lastFrameAtMs, record.lastFrameAtMs);
    movement = Math.max(movement, movementOf(record.samples, nowMs));
    if (record.isRecovered && (recheck === null || record.requestId === recheck.requestId)) {
      isRecovered = true;
    }
  }
  return {
    lastFrameAt: lastFrameAtMs > 0 ? new Date(lastFrameAtMs) : null,
    movement30s: movement,
    isRecovered,
    recheckRequestId: recheck?.requestId ?? null,
    isUndeterminable: recheck !== null && !recheck.hasVerifiedFrame,
  };
}

/** 재확인 판정(#105)이 읽는 카메라 한 대의 자료. 시각은 서버가 받은 시각입니다. */
export interface RecheckCamera {
  deviceId: string;
  /** 마지막 프레임을 받은 시각(ms) */
  lastFrameAtMs: number;
  /** 마지막 프레임이 따른 재확인 요청 번호. 검사를 통과하지 않은 좌표(재확인 전 좌표 포함)는 null */
  requestId: string | null;
  /** 마지막 프레임의 자세. 모르면 null */
  lastPosture: Posture | PostureSummary | null;
  /** 앉음·섬이 `alert.recovery_hold_sec` 이상 이어짐 */
  isRecovered: boolean;
  /** 선 자세만 `alert.recovery_hold_sec` 이상 이어짐. 시연 묶음(`sit`)의 재확인이 씁니다(부록 B 340번). */
  isStandingRecovered: boolean;
}

/** 사건의 카메라별 판정 자료와 진행 중인 재확인 요청 번호. 판정 규칙은 `@ai-care/shared/escalation`의 `decideRecheck`에 있습니다. */
export async function readRecheckCameras(
  redis: RedisLike,
  incidentId: string,
): Promise<{ recheckRequestId: string | null; cameras: RecheckCamera[]; summaries: PostureSummaryRecord[] }> {
  const hash = await redis.hgetall(judgmentKey(incidentId));
  const recheck = parse<RecheckRecord>(hash.recheck);
  const cameras: RecheckCamera[] = [];
  const summaries: PostureSummaryRecord[] = [];
  for (const [field, raw] of Object.entries(hash)) {
    if (field.startsWith("summary:")) {
      const summary = parse<PostureSummaryRecord>(raw);
      if (summary) {
        summaries.push(summary);
      }
      continue;
    }
    if (!field.startsWith("device:")) {
      continue;
    }
    const record = parse<DeviceRecord>(raw);
    if (!record) {
      continue;
    }
    cameras.push({
      deviceId: field.slice("device:".length),
      lastFrameAtMs: record.lastFrameAtMs,
      requestId: record.requestId,
      lastPosture: record.lastPosture ?? null,
      isRecovered: record.isRecovered,
      isStandingRecovered: record.isStandingRecovered ?? false,
    });
  }
  return { recheckRequestId: recheck?.requestId ?? null, cameras, summaries };
}

/** "상태를 볼 수 없음"(#129) 판정이 읽는 카메라 한 대의 좌표 수신 상태. 시각은 서버가 받은 시각(ms)입니다. */
export interface CameraPresence {
  deviceId: string;
  lastFrameAtMs: number;
  /** 이어서 들어오기 시작한 시각 */
  streakSinceMs: number;
}

/** 사건의 카메라별 좌표 수신 상태. 좌표를 한 번도 보내지 않은 카메라는 없습니다. */
export async function readCameraPresence(redis: RedisLike, incidentId: string): Promise<CameraPresence[]> {
  const hash = await redis.hgetall(judgmentKey(incidentId));
  const cameras: CameraPresence[] = [];
  for (const [field, raw] of Object.entries(hash)) {
    if (!field.startsWith("device:")) {
      continue;
    }
    const record = parse<DeviceRecord>(raw);
    if (!record || record.lastFrameAtMs <= 0) {
      continue;
    }
    cameras.push({ deviceId: field.slice("device:".length), lastFrameAtMs: record.lastFrameAtMs, streakSinceMs: record.streakSinceMs ?? record.lastFrameAtMs });
  }
  return cameras;
}

/**
 * 감지 폰이 상태 조회에 실어 보낸 자세 요약(F-ESC-11). 좌표는 없습니다. 시각은 서버가 받은 시각입니다.
 * `requestId`는 재확인 중 검사를 통과한 요약에만 있고, 그 밖의 요약은 null입니다(재확인에 쓰지 않음).
 */
export interface PostureSummaryRecord {
  deviceId: string;
  requestId: string | null;
  posture: PostureSummary;
  receivedAtMs: number;
}

export const postureSummaryField = (deviceId: string) => `summary:${deviceId}`;

/** 카메라(기기)마다 가장 최근 자세 요약 하나를 둡니다. 카메라마다 자기 필드만 쓰므로 서로 덮어쓰지 않습니다. */
export async function storePostureSummary(redis: RedisLike, incidentId: string, record: PostureSummaryRecord): Promise<void> {
  const key = judgmentKey(incidentId);
  await redis.hset(key, postureSummaryField(record.deviceId), JSON.stringify(record));
  await redis.expire(key, SKELETON_TTL_SEC);
}

/** 사건에 저장된 자세 요약 전부(카메라마다 하나). */
export async function readPostureSummaries(redis: RedisLike, incidentId: string): Promise<PostureSummaryRecord[]> {
  const hash = await redis.hgetall(judgmentKey(incidentId));
  const summaries: PostureSummaryRecord[] = [];
  for (const [field, raw] of Object.entries(hash)) {
    if (!field.startsWith("summary:")) {
      continue;
    }
    const record = parse<PostureSummaryRecord>(raw);
    if (record) {
      summaries.push(record);
    }
  }
  return summaries;
}

/** 새 재확인 요청 번호를 판정 자료에 둡니다. 이 번호의 좌표가 검사를 통과하기 전까지 결과는 "판정 불가"입니다. */
export async function startRecheckJudgment(
  redis: RedisLike,
  incidentId: string,
  requestId: string,
  previousRequestId: string | null = null,
): Promise<void> {
  const key = judgmentKey(incidentId);
  await redis.hset(key, "recheck", JSON.stringify({ requestId, previousRequestId, hasVerifiedFrame: false } satisfies RecheckRecord));
  await redis.expire(key, SKELETON_TTL_SEC);
}

/** 검사를 통과한 좌표가 왔음을 표시합니다. 지금 요청 번호와 같을 때만 바꿉니다. */
export async function markRecheckVerified(redis: RedisLike, incidentId: string, requestId: string): Promise<void> {
  const key = judgmentKey(incidentId);
  const current = parse<RecheckRecord>(await redis.hget(key, "recheck"));
  if (current?.requestId === requestId && !current.hasVerifiedFrame) {
    await redis.hset(key, "recheck", JSON.stringify({ ...current, hasVerifiedFrame: true } satisfies RecheckRecord));
  }
}

/** 바로 앞에 내고 바뀐 요청 번호인지. 새 요청이 나간 뒤에도 잠시 앞 번호가 실린 좌표가 들어옵니다. */
export async function isSupersededRecheckRequest(redis: RedisLike, incidentId: string, requestId: string): Promise<boolean> {
  const current = parse<RecheckRecord>(await redis.hget(judgmentKey(incidentId), "recheck"));
  return current?.previousRequestId === requestId;
}

/** 재확인이 끝났을 때(#105) 요청 번호 표시를 지웁니다. 좌표 자료는 그대로 둡니다. */
export async function endRecheckJudgment(redis: RedisLike, incidentId: string): Promise<void> {
  await redis.hdel(judgmentKey(incidentId), "recheck");
}

/**
 * 재확인 좌표의 순번이 그 카메라가 이 요청 번호로 이미 보낸 것보다 클 때만 받아들이고 기록합니다(다시 보내기 막기).
 * 감지 폰마다 순번을 따로 늘리므로 순번은 카메라별로 셉니다. 사건 하나에 하나로 세면 두 번째 카메라의 좌표가 모두 거부됩니다.
 * 받아들였으면 true.
 */
export async function advanceDeviceRecheckSeq(
  redis: RedisLike,
  input: { incidentId: string; recheckRequestId: string; deviceId: string; seq: number },
): Promise<boolean> {
  return redis.hsetIfGreater(judgmentKey(input.incidentId), `seq:${input.recheckRequestId}:${input.deviceId}`, input.seq, SKELETON_TTL_SEC);
}

/** 같은 폰의 거부 횟수를 하나 올리고 올린 뒤 값을 돌려줍니다. */
export async function countRecheckRejection(redis: RedisLike, incidentId: string, deviceId: string): Promise<number> {
  const key = judgmentKey(incidentId);
  const field = `reject:${deviceId}`;
  // 같은 폰의 좌표가 서버 여러 대에서 동시에 거부돼도 횟수를 놓치지 않게 한 번에 올립니다.
  const count = await redis.hincrby(key, field, 1);
  await redis.expire(key, SKELETON_TTL_SEC);
  return count;
}

import { describe, expect, it } from "vitest";
import type { PostureSummaryRecord, RecheckCamera } from "../realtime/skeleton-store.js";
import { firstNotifyLatencyMs } from "../notification/push-send-handler.js";
import { escalationTimerKey } from "./timers.js";
import { decideRecheck } from "./recheck.js";
import { isAutoCallEligible, uniqueAlertAssignees } from "./recheck-handlers.js";

// 재확인 판정 규칙(명세 03 F-ESC-03 판정 표·2·3번, 이슈 #105 할 일 1·2)을 DB 없이 확인합니다.

const REQ = "11111111-1111-4111-8111-111111111111";
const OLD = "22222222-2222-4222-8222-222222222222";
const NOW = 1_000_000;
const STALE_SEC = 10;

const cam = (over: Partial<RecheckCamera> = {}): RecheckCamera => ({
  deviceId: "33333333-3333-4333-8333-333333333333",
  lastFrameAtMs: NOW - 1000,
  requestId: REQ,
  lastPosture: "LYING",
  isRecovered: false,
  isStandingRecovered: false,
  ...over,
});

const decide = (cameras: RecheckCamera[], requestId: string | null = REQ) => decideRecheck({ recheckRequestId: requestId, cameras }, NOW, STALE_SEC);

describe("decideRecheck (재확인 판정)", () => {
  it("누운 좌표면 위험 지속이다", () => {
    expect(decide([cam()])).toEqual({ result: "DANGER_PERSISTS", reason: "NOT_UPRIGHT" });
  });

  it("앉음·섬이 회복 시간을 채우면 회복이다", () => {
    expect(decide([cam({ lastPosture: "SIT_OR_STAND", isRecovered: true })])).toEqual({ result: "RECOVERED", reason: "RECOVERED" });
  });

  it("카메라 2대 중 1대만 회복을 봐도 회복이다(나머지 1대가 누움이어도)", () => {
    expect(decide([cam({ deviceId: "a" }), cam({ deviceId: "b", lastPosture: "SITTING", isRecovered: true })]).result).toBe("RECOVERED");
  });

  it("회복을 본 카메라 없이 한 대라도 누움이면 위험 지속이다(다른 카메라가 가림이어도)", () => {
    expect(decide([cam({ deviceId: "a", lastPosture: "UNKNOWN" }), cam({ deviceId: "b" })]).result).toBe("DANGER_PERSISTS");
  });

  it("받은 지 10초가 넘은 좌표뿐이면 판정 불가다(기기 시각이 아니라 서버가 받은 시각으로 봄)", () => {
    expect(decide([cam({ lastFrameAtMs: NOW - STALE_SEC * 1000 - 1 })])).toEqual({ result: "UNKNOWN", reason: "STALE" });
    expect(decide([cam({ lastFrameAtMs: NOW - STALE_SEC * 1000 })]).result).toBe("DANGER_PERSISTS");
  });

  it("오래된 카메라의 회복은 세지 않는다", () => {
    expect(decide([cam({ deviceId: "a", lastFrameAtMs: NOW - 20_000, lastPosture: "STANDING", isRecovered: true }), cam({ deviceId: "b" })]).result).toBe("DANGER_PERSISTS");
  });

  it("지금 요청 번호로 검사를 통과한 좌표가 없으면 판정 불가다(재확인 전 좌표, 앞 번호의 좌표)", () => {
    expect(decide([cam({ requestId: null }), cam({ requestId: OLD })])).toEqual({ result: "UNKNOWN", reason: "NO_VERIFIED_FRAME" });
    expect(decide([], null)).toEqual({ result: "UNKNOWN", reason: "NO_REQUEST" });
  });

  it("가림뿐이면 판정 불가, 아직 회복 시간을 채우지 못한 앉음은 판정 불가(회복 중)다", () => {
    expect(decide([cam({ lastPosture: "NOT_VISIBLE" })])).toEqual({ result: "UNKNOWN", reason: "OCCLUDED" });
    expect(decide([cam({ lastPosture: null })]).reason).toBe("OCCLUDED");
    expect(decide([cam({ lastPosture: "SIT_OR_STAND" })])).toEqual({ result: "UNKNOWN", reason: "RECOVERING" });
  });
});

describe("decideRecheck 시연 묶음(`sit`, 부록 B 340번)", () => {
  const decideSit = (cameras: RecheckCamera[]) => decideRecheck({ recheckRequestId: REQ, cameras }, NOW, STALE_SEC, { isSitDemo: true });

  it("앉아 있으면 회복 시간을 채웠어도 위험 지속이다(앉음은 회복이 아님)", () => {
    expect(decideSit([cam({ lastPosture: "SITTING", isRecovered: true })])).toEqual({ result: "DANGER_PERSISTS", reason: "NOT_UPRIGHT" });
  });

  it("자세 요약의 앉음·섬(SIT_OR_STAND)도 위험 지속이다(감지 앱의 시연 묶음 확정 조건과 같음)", () => {
    expect(decideSit([cam({ lastPosture: "SIT_OR_STAND", isRecovered: true })]).result).toBe("DANGER_PERSISTS");
  });

  it("누워 있어도 위험 지속이다", () => {
    expect(decideSit([cam()]).result).toBe("DANGER_PERSISTS");
  });

  it("선 자세가 회복 시간을 채우면 회복이다", () => {
    expect(decideSit([cam({ lastPosture: "STANDING", isRecovered: true, isStandingRecovered: true })])).toEqual({ result: "RECOVERED", reason: "RECOVERED" });
  });

  it("아직 회복 시간을 채우지 못한 선 자세는 판정 불가(회복 중), 가림뿐이면 판정 불가다", () => {
    expect(decideSit([cam({ lastPosture: "STANDING" })])).toEqual({ result: "UNKNOWN", reason: "RECOVERING" });
    expect(decideSit([cam({ lastPosture: "UNKNOWN" })])).toEqual({ result: "UNKNOWN", reason: "OCCLUDED" });
  });

  it("오래된 좌표·지금 요청 번호가 아닌 좌표는 시연 묶음에서도 판정 불가다", () => {
    expect(decideSit([cam({ lastPosture: "SITTING", lastFrameAtMs: NOW - 11_000 })]).reason).toBe("STALE");
    expect(decideSit([cam({ lastPosture: "SITTING", requestId: OLD })]).reason).toBe("NO_VERIFIED_FRAME");
  });

  it("시연 묶음이 아니면 앉음이 회복 시간을 채웠을 때 회복이다(높음·보통·낮음은 그대로)", () => {
    expect(decide([cam({ lastPosture: "SITTING", isRecovered: true })]).result).toBe("RECOVERED");
  });
});

describe("isAutoCallEligible (자동 신고 조건의 사건 종류 부분)", () => {
  const fall = { high_score_threshold: 70 };
  it("낙상은 의심 점수가 높은 점수 기준 이상일 때만", () => {
    expect(isAutoCallEligible({ type: "FALL", score: 70 }, fall)).toBe(true);
    expect(isAutoCallEligible({ type: "FALL", score: 69 }, fall)).toBe(false);
    expect(isAutoCallEligible({ type: "FALL", score: null }, fall)).toBe(false);
  });
  it("시연 민감도(`sit`)면 낙상의 점수 조건을 보지 않고, 누움·도움 요청은 그대로다 (#733)", () => {
    const demo = { isDemoSensitivity: true };
    expect(isAutoCallEligible({ type: "FALL", score: 60 }, fall, demo)).toBe(true);
    expect(isAutoCallEligible({ type: "FALL", score: null }, fall, demo)).toBe(true);
    expect(isAutoCallEligible({ type: "FALL", score: 60 }, fall, { isDemoSensitivity: false })).toBe(false);
    expect(isAutoCallEligible({ type: "HELP_REQUEST", score: null }, fall, demo)).toBe(false);
  });
  it("누움 사건은 누움 기준을 채운 사실로 대신하고, 도움 요청은 이 경로가 아니다", () => {
    expect(isAutoCallEligible({ type: "LYING_LONG", score: null }, fall)).toBe(true);
    expect(isAutoCallEligible({ type: "HELP_REQUEST", score: null }, fall)).toBe(false);
  });
});

describe("escalationTimerKey", () => {
  it("처음 등록은 contracts 형식 그대로, 다시 등록하면 회차를 붙인다", () => {
    expect(escalationTimerKey("i-1", 2, "RECHECK")).toBe("ESCALATION_TIMER:i-1:2:RECHECK");
    expect(escalationTimerKey("i-1", 2, "RECHECK", 3)).toBe("ESCALATION_TIMER:i-1:2:RECHECK:3");
  });
});

describe("firstNotifyLatencyMs (늦게 도착한 기록의 재확인 뒤 1차, PR #260 남은 것)", () => {
  const sent = new Date("2026-12-07T05:00:00.000Z");
  const received = new Date(sent.getTime() + 300);
  const stepEntered = new Date(received.getTime() + 30_000);
  const accepted = new Date(stepEntered.getTime() + 200);
  it("재확인으로 1차가 시작된 늦은 기록은 기다린 재확인 시간을 빼고 잰다(전달 300ms + 1차 시작 뒤 200ms)", () => {
    expect(firstNotifyLatencyMs({ deviceSentAt: sent, receivedAt: received, stepEnteredAt: stepEntered, lateBySec: 700, recheckResult: "DANGER_PERSISTS" }, accepted)).toBe(500);
  });
  it("재확인 없이 나중에 1차가 시작된 사건(제때 온 낙상이 붙음 등)은 여전히 재지 않는다", () => {
    expect(firstNotifyLatencyMs({ deviceSentAt: sent, receivedAt: received, stepEnteredAt: stepEntered, lateBySec: 700, recheckResult: null }, accepted)).toBeNull();
    expect(firstNotifyLatencyMs({ deviceSentAt: sent, receivedAt: received, stepEnteredAt: stepEntered, lateBySec: null, recheckResult: null }, accepted)).toBeNull();
  });
  it("바로 1차가 시작된 사건은 전과 같다", () => {
    expect(firstNotifyLatencyMs({ deviceSentAt: sent, receivedAt: received, stepEnteredAt: received }, accepted)).toBe(accepted.getTime() - sent.getTime());
  });
});

describe("1·2차 동시 알림을 받을 사람 (#343)", () => {
  const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  it("1·2차가 다르면 둘 다, 1차가 앞이다", () => {
    expect(uniqueAlertAssignees({ first: A, second: B })).toEqual([A, B]);
  });
  it("같은 사람이 1·2차 양쪽이면 한 번만 넣는다", () => {
    expect(uniqueAlertAssignees({ first: A, second: A })).toEqual([A]);
  });
  it("한 자리만 배정돼 있으면 그 사람만, 아무도 없으면 빈 목록이다", () => {
    expect(uniqueAlertAssignees({ first: A, second: null })).toEqual([A]);
    expect(uniqueAlertAssignees({ first: null, second: B })).toEqual([B]);
    expect(uniqueAlertAssignees({ first: null, second: null })).toEqual([]);
  });
});

// 재확인의 두 번째 경로: 감지 폰의 자세 요약(명세 03 F-ESC-11, 이슈 #177). 시각은 모두 서버가 받은 시각입니다.
describe("decideRecheck (자세 요약, F-ESC-11)", () => {
  const SUMMARY_STALE_SEC = 40;
  const summary = (over: Partial<PostureSummaryRecord> = {}): PostureSummaryRecord => ({
    deviceId: "44444444-4444-4444-8444-444444444444",
    requestId: REQ,
    posture: "LYING",
    receivedAtMs: NOW - 5000,
    ...over,
  });
  const decideWith = (cameras: RecheckCamera[], summaries: PostureSummaryRecord[], options: { isSitDemo?: boolean } = {}) =>
    decideRecheck({ recheckRequestId: REQ, cameras, summaries }, NOW, STALE_SEC, { ...options, summaryStaleSec: SUMMARY_STALE_SEC });

  it("실시간 좌표가 없고 요약이 누움이면 위험 지속이다", () => {
    expect(decideWith([], [summary()])).toEqual({ result: "DANGER_PERSISTS", reason: "SUMMARY_DANGER" });
  });

  it("실시간 좌표가 10초 넘게 없으면(오래됨) 요약을 쓴다", () => {
    expect(decideWith([cam({ lastFrameAtMs: NOW - STALE_SEC * 1000 - 1, lastPosture: "SIT_OR_STAND", isRecovered: true })], [summary()]).reason).toBe("SUMMARY_DANGER");
  });

  it("실시간 좌표가 10초 안에 있으면 요약을 쓰지 않는다(좌표가 위험 지속, 요약이 앉음이어도)", () => {
    expect(decideWith([cam()], [summary({ posture: "SIT_OR_STAND" })])).toEqual({ result: "DANGER_PERSISTS", reason: "NOT_UPRIGHT" });
  });

  it("실시간 좌표가 있는데 가림뿐이어도 요약으로 판정하지 않는다", () => {
    expect(decideWith([cam({ lastPosture: "NOT_VISIBLE" })], [summary()])).toEqual({ result: "UNKNOWN", reason: "OCCLUDED" });
  });

  it("요약이 앉음·섬이면 회복이다", () => {
    expect(decideWith([], [summary({ posture: "SIT_OR_STAND" })])).toEqual({ result: "RECOVERED", reason: "SUMMARY_RECOVERED" });
  });

  it("요약이 사람 안 보임이면 판정 불가다(둘 다 없음 → 상태를 볼 수 없음은 #129)", () => {
    expect(decideWith([], [summary({ posture: "NOT_VISIBLE" })])).toEqual({ result: "UNKNOWN", reason: "SUMMARY_NOT_VISIBLE" });
  });

  it("받은 지 40초가 넘은 요약, 지금 요청 번호가 아닌 요약은 쓰지 않는다", () => {
    expect(decideWith([], [summary({ receivedAtMs: NOW - SUMMARY_STALE_SEC * 1000 - 1 })])).toEqual({ result: "UNKNOWN", reason: "NO_VERIFIED_FRAME" });
    expect(decideWith([], [summary({ receivedAtMs: NOW - SUMMARY_STALE_SEC * 1000 })]).result).toBe("DANGER_PERSISTS");
    expect(decideWith([], [summary({ requestId: OLD }), summary({ requestId: null })])).toEqual({ result: "UNKNOWN", reason: "NO_VERIFIED_FRAME" });
  });

  it("오래된 좌표뿐이고 요약도 없으면 지금처럼 판정 불가(오래됨)다", () => {
    expect(decideWith([cam({ lastFrameAtMs: NOW - 20_000 })], [])).toEqual({ result: "UNKNOWN", reason: "STALE" });
  });

  it("카메라 2대: 한 대라도 앉음·섬이면 회복, 아니면 한 대라도 누움이면 위험 지속이다", () => {
    expect(decideWith([], [summary({ deviceId: "a" }), summary({ deviceId: "b", posture: "SIT_OR_STAND" })]).result).toBe("RECOVERED");
    expect(decideWith([], [summary({ deviceId: "a", posture: "NOT_VISIBLE" }), summary({ deviceId: "b" })]).result).toBe("DANGER_PERSISTS");
  });

  it("시연 묶음(앉음도 위험 지속)에서는 요약의 앉음·섬도 위험 지속이고, 요약만으로는 회복이 되지 않는다", () => {
    expect(decideWith([], [summary({ posture: "SIT_OR_STAND" })], { isSitDemo: true })).toEqual({ result: "DANGER_PERSISTS", reason: "SUMMARY_DANGER" });
    expect(decideWith([], [summary({ posture: "NOT_VISIBLE" })], { isSitDemo: true }).result).toBe("UNKNOWN");
  });

  it("요약 유효시간을 주지 않으면 요약을 쓰지 않는다(지금 동작 그대로)", () => {
    expect(decideRecheck({ recheckRequestId: REQ, cameras: [], summaries: [summary()] }, NOW, STALE_SEC)).toEqual({ result: "UNKNOWN", reason: "NO_VERIFIED_FRAME" });
  });
});

// 이슈 #183: 남은 열람 시간 계산과 열람 상태(서버가 준 만료 시각과 닫힘만 따름).
import { describe, expect, it } from "vitest";
import { LIVE_CLOSED_TEXT, closedReasonOf, formatLiveRemaining, liveRemainingSec, staffLiveState } from "./view.js";

const NOW = Date.parse("2026-12-08T05:00:00Z");
const iso = (sec: number) => new Date(NOW + sec * 1000).toISOString();

describe("liveRemainingSec·formatLiveRemaining", () => {
  it("서버가 준 만료 시각까지 남은 초를 올림으로 세고, 지나면 0이다", () => {
    expect(liveRemainingSec(iso(600), NOW)).toBe(600);
    expect(liveRemainingSec(iso(0.2), NOW)).toBe(1);
    expect(liveRemainingSec(iso(-5), NOW)).toBe(0);
  });
  it("시각이 없거나 읽지 못하면 null이다", () => {
    expect(liveRemainingSec(null, NOW)).toBeNull();
    expect(liveRemainingSec("not-a-date", NOW)).toBeNull();
  });
  it("분:초로 쓴다", () => {
    expect(formatLiveRemaining(600)).toBe("10:00");
    expect(formatLiveRemaining(65)).toBe("1:05");
    expect(formatLiveRemaining(0)).toBe("0:00");
  });
});

describe("staffLiveState", () => {
  const open = { status: "NOTIFYING_1ST" as const, live: { expiresAt: iso(300) } };

  it("상세에 live.expiresAt이 있으면 열람 중이고 남은 시간을 준다", () => {
    expect(staffLiveState(open, null, false, NOW)).toEqual({ kind: "OPEN", expiresAt: iso(300), remainingSec: 300 });
  });
  it("남은 시간이 0이어도 서버가 live를 비우기 전에는 끝났다고 하지 않는다", () => {
    expect(staffLiveState(open, null, true, NOW + 400_000)).toMatchObject({ kind: "OPEN", remainingSec: 0 });
  });
  it("LIVE_CLOSED를 받았으면 그 사유가 먼저다", () => {
    expect(staffLiveState(open, "INCIDENT_CLOSED", true, NOW)).toEqual({ kind: "CLOSED", reason: "INCIDENT_CLOSED" });
  });
  it("보던 중 live가 사라지면 진행 중 사건은 시간 끝, 끝난 사건은 사건 종료다", () => {
    expect(staffLiveState({ status: "NOTIFYING_2ND", live: null }, null, true, NOW)).toEqual({ kind: "CLOSED", reason: "TIME_OVER" });
    expect(staffLiveState({ status: "RESOLVED", live: null }, null, true, NOW)).toEqual({ kind: "CLOSED", reason: "INCIDENT_CLOSED" });
  });
  it("처음부터 live가 없으면 열람 영역을 보이지 않는다", () => {
    expect(staffLiveState({ status: "NOTIFYING_1ST", live: null }, null, false, NOW)).toBeNull();
  });
  it("사유 문구", () => {
    expect(LIVE_CLOSED_TEXT.TIME_OVER).toBe("열람 시간이 끝났습니다");
    expect(LIVE_CLOSED_TEXT.INCIDENT_CLOSED).toBe("사건이 종료되었습니다");
    expect(closedReasonOf("ESCALATED_119")).toBe("TIME_OVER");
    expect(closedReasonOf("DISMISSED")).toBe("INCIDENT_CLOSED");
  });
});

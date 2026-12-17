// 실시간 열람 시간 표시(명세 03 F-LIVE-01, 05장 `ST-020` 요소 6·`GD-020` 요소 4, 이슈 #183).
// 남은 시간은 서버가 준 만료 시각(`expiresAt`)으로 잽니다. 끝났는지는 서버가 정하고(상세의 `live`, 403 `LIVE_ACCESS_EXPIRED`, `LIVE_CLOSED`),
// 이 파일은 그 값을 문구로 옮기기만 합니다. 기기 시계가 0이 되어도 끝났다고 쓰지 않고 서버에 다시 묻습니다.
import type { IncidentStatus, LiveClosedReason } from "@ai-care/contracts";

/** `LIVE_CLOSED`의 `reason`별 문구(이슈 #183 할 일 3) */
export const LIVE_CLOSED_TEXT: Record<LiveClosedReason, string> = {
  TIME_OVER: "열람 시간이 끝났습니다",
  INCIDENT_CLOSED: "사건이 종료되었습니다",
};

/** 사건이 진행 중인 상태. 끝난 사건(`RESOLVED`·`DISMISSED`)은 열람을 바로 닫습니다(F-LIVE-01 5번). */
const OPEN_STATUSES: ReadonlySet<IncidentStatus> = new Set<IncidentStatus>(["NOTIFYING_1ST", "NOTIFYING_2ND", "RECOVERY_PENDING", "ESCALATED_119"]);

/** 만료 시각까지 남은 초(0 이상, 올림). 시각을 읽지 못하면 `null`입니다. */
export function liveRemainingSec(expiresAt: string | null, nowMs: number): number | null {
  if (expiresAt === null) return null;
  const until = Date.parse(expiresAt);
  if (Number.isNaN(until)) return null;
  return Math.max(0, Math.ceil((until - nowMs) / 1000));
}

/** "9:05"처럼 분:초. 한 시간이 넘어도 분으로 셉니다(열람 시간은 10분 단위). */
export function formatLiveRemaining(sec: number): string {
  const minutes = Math.floor(sec / 60);
  const seconds = sec % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

/** 열람 영역에 보일 것. `null`이면 열람 영역을 보이지 않습니다. */
export type LiveTimeState = { kind: "OPEN"; expiresAt: string; remainingSec: number } | { kind: "CLOSED"; reason: LiveClosedReason };

/** 서버가 열람을 닫았지만 `LIVE_CLOSED`를 받지 못했을 때의 사유. 사건이 끝났으면 사건 종료, 아니면 시간 끝입니다. */
export function closedReasonOf(status: IncidentStatus): LiveClosedReason {
  return OPEN_STATUSES.has(status) ? "TIME_OVER" : "INCIDENT_CLOSED";
}

/**
 * 담당자 화면(`ST-020`)의 열람 상태.
 * - `LIVE_CLOSED`를 받았으면 그 사유
 * - 사건 상세에 `live.expiresAt`이 있으면 열람 중(남은 시간)
 * - 열람 중이던 화면에서 상세의 `live`가 사라졌으면 서버가 닫은 것이라 사건 상태로 사유를 고름
 * - 처음부터 `live`가 없으면 열람 영역을 보이지 않음
 */
export function staffLiveState(
  detail: { status: IncidentStatus; live: { expiresAt: string | null } | null },
  closedReason: LiveClosedReason | null,
  hasSeenLive: boolean,
  nowMs: number,
): LiveTimeState | null {
  if (closedReason) return { kind: "CLOSED", reason: closedReason };
  const expiresAt = detail.live?.expiresAt ?? null;
  const remainingSec = liveRemainingSec(expiresAt, nowMs);
  if (expiresAt !== null && remainingSec !== null) return { kind: "OPEN", expiresAt, remainingSec };
  if (hasSeenLive) return { kind: "CLOSED", reason: closedReasonOf(detail.status) };
  return null;
}

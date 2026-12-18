import type { IncidentOutcome, IncidentStatus, IncidentType, StatisticsDuration, StatisticsResponse } from "@ai-care/contracts";

// 사건·응답 통계의 집계 (명세 04 F-MON-04, 이슈 #190). DB를 읽지 않는 순수 함수라 합계 규칙을 단독으로 시험합니다.
// 입력은 저장소가 읽어 온 사건 한 줄씩이고, 대상자 이름·주소 같은 개인정보는 입력에 없습니다.

export interface StatisticsIncidentRow {
  type: IncidentType;
  status: IncidentStatus;
  outcome: IncidentOutcome | null;
  /** 119로 넘긴 시각(`incidents.escalated_at`) */
  escalatedAt: Date | null;
  /** 끝났거나 지금 있는 알림 단계(1·2). 단계가 없는 사건은 null */
  currentStep: number | null;
  closeMethod: string | null;
  /** 사건의 첫 발송 시각(`incidents.step1_notified_at`) */
  sentAt: Date | null;
  /** 첫 열람 시각: 이 사건 체인 알림의 `READ` 이력 중 가장 이른 것 */
  firstReadAt: Date | null;
  /** 첫 조치 시각: `incident_actions.acted_at` 중 가장 이른 것 */
  firstActionAt: Date | null;
  /** 복구 뒤 이어 간 사건(`incident_events`에 `RESUMED`가 있음, F-ESC-08) */
  isResumed: boolean;
}

export interface StatisticsReportRow {
  createdAt: Date;
  approvedAt: Date;
}

export interface StatisticsPeriod {
  from: string;
  to: string;
}

type ClosingKey = "FIRST_STEP" | "SECOND_STEP" | "CALL_119" | "OPEN";

/** 사건 상태를 단계별 종료 4칸 가운데 하나로 옮깁니다(계약 `StatisticsResponse.closing` 주석의 규칙). */
export function closingOf(row: Pick<StatisticsIncidentRow, "status" | "escalatedAt" | "currentStep" | "closeMethod">): ClosingKey {
  if (row.status === "NOTIFYING_1ST" || row.status === "NOTIFYING_2ND" || row.status === "RECOVERY_PENDING") return "OPEN";
  if (row.status === "ESCALATED_119" || row.escalatedAt !== null || row.closeMethod === "CALL_119") return "CALL_119";
  return row.currentStep === 2 ? "SECOND_STEP" : "FIRST_STEP";
}

const round1 = (value: number) => Math.round(value * 10) / 10;

/** 초 단위 분포. 값이 없으면 `count` 0과 `null`. 음수(시각 어긋남)는 0으로 봅니다. */
export function durationOf(secs: number[]): StatisticsDuration {
  if (secs.length === 0) return { count: 0, averageSec: null, medianSec: null };
  const sorted = secs.map((value) => Math.max(0, value)).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const average = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  return { count: sorted.length, averageSec: round1(average), medianSec: round1(median) };
}

const secBetween = (from: Date, to: Date) => (to.getTime() - from.getTime()) / 1000;

export function aggregateStatistics(period: StatisticsPeriod, rows: StatisticsIncidentRow[], reports: StatisticsReportRow[]): StatisticsResponse {
  const total = rows.length;
  const byType = { FALL: 0, HELP_REQUEST: 0, LYING_LONG: 0 };
  const byOutcome = { REAL_FALL: 0, FALSE_ALARM: 0, OTHER: 0, UNCLASSIFIED: 0 };
  const closingCount: Record<ClosingKey, number> = { FIRST_STEP: 0, SECOND_STEP: 0, CALL_119: 0, OPEN: 0 };
  const toRead: number[] = [];
  const toAction: number[] = [];
  let resumedCount = 0;

  for (const row of rows) {
    byType[row.type] += 1;
    byOutcome[row.outcome ?? "UNCLASSIFIED"] += 1;
    closingCount[closingOf(row)] += 1;
    if (row.isResumed) {
      resumedCount += 1;
      continue; // 응답 시간에는 장애 시간이 섞이므로 뺍니다.
    }
    if (row.sentAt && row.firstReadAt) toRead.push(secBetween(row.sentAt, row.firstReadAt));
    if (row.sentAt && row.firstActionAt) toAction.push(secBetween(row.sentAt, row.firstActionAt));
  }

  const classified = total - byOutcome.UNCLASSIFIED;
  const share = (count: number) => ({ count, ratio: total === 0 ? null : count / total });
  return {
    period: { from: period.from, to: period.to },
    incidents: { total, byType, byOutcome, resumedCount, falseAlarmRate: classified === 0 ? null : byOutcome.FALSE_ALARM / classified },
    responseTimes: { sentToRead: durationOf(toRead), sentToAction: durationOf(toAction) },
    closing: {
      FIRST_STEP: share(closingCount.FIRST_STEP),
      SECOND_STEP: share(closingCount.SECOND_STEP),
      CALL_119: share(closingCount.CALL_119),
      OPEN: share(closingCount.OPEN),
    },
    reportApproval: durationOf(reports.map((report) => secBetween(report.createdAt, report.approvedAt))),
  };
}

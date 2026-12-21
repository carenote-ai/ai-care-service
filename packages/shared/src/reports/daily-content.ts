import type { AnomalyCode, DailyReportContent, DailyReportLlmOutput } from "@ai-care/contracts";
import { ActivityBucket, NO_RECORD } from "@ai-care/contracts";
import { z } from "zod";
import { kstIsoString } from "./incident-handling.js";
import { baselineDates, compareWithBaseline, type BaselineConfig } from "./baseline.js";
import { detectAnomalies, type AnomalyIncident, type AnomalyVisitLog, type DetectedAnomaly } from "./anomalies.js";

// 일일 리포트 본문 `reports.content` 만들기 (명세 06장 8-1, 04 F-RPT-01 보고서 구성). 코드가 채우는 부분과 AI가 채우는 부분을 나눕니다.
// 활동 요약(구성 3)은 자세별 시간만, 머리말(구성 0) "어디서"는 사람이 보인 카메라의 위치 목록만 `activity_batches`로 채웁니다(#380).
// 카메라별 활동 시간·가동률·감지 가능 시간(`byCamera`)은 활동 묶음과 heartbeat로 채우고, 시간대별 활동량(`hourly`)은 비워 둡니다.
// 평소 대비(`baseline`)는 지난 `lying.baseline_days`일의 활동 요약 묶음(`pastActivityBatches`)을 날짜마다 같은 방식으로 세어 견줍니다(#189, `baseline.ts`).
// 종합 상태의 `activity`는 값 목록이 명세에 없어 `NO_RECORD`로 둡니다. 보호자용(`guardian`)은 따로 생성한 문장으로 `generateDailyReport`가 채웁니다(#115).

export interface DailyVisitLog extends AnomalyVisitLog {
  serviceType: string | null;
  endTime: string | null;
  mealCount: number | null;
  memo: string | null;
}

export interface DailyIncident extends AnomalyIncident {
  displayNo: string;
  type: DailyReportContent["incidents"][number]["type"];
  outcome: DailyReportContent["incidents"][number]["outcome"];
  reportId: string | null;
}

/** 그날에 걸친 활동 요약 1시간 묶음 한 개(`activity_batches` 행)와 그 카메라의 표시 이름. */
export interface DailyActivityBatch {
  deviceId: string;
  cameraLabel: string;
  hourStart: Date;
  /** DB의 JSON 그대로. 형식이 맞지 않는 묶음은 집계에서 뺍니다. */
  buckets: unknown;
}

/** 대상자의 카메라 한 대의 그날 가동률(`computeRecipientDayStats`). */
export interface DailyCamera {
  deviceId: string;
  label: string;
  /** 0~1. 분모가 0이면 `null` */
  uptimeRatio: number | null;
  detectableMinutes: number;
}

export interface DailyReportInput {
  date: string;
  recipientName: string;
  visitLogs: readonly DailyVisitLog[];
  incidents: readonly DailyIncident[];
  /** 없으면 활동 요약은 0분, "어디서"는 빈 목록입니다. */
  activityBatches?: readonly DailyActivityBatch[];
  cameras?: readonly DailyCamera[];
  /** `report.low_uptime_pct`. 없으면 `LOW_UPTIME`을 판정하지 않습니다. */
  lowUptimePct?: number;
  /** `lying.baseline_days`·`lying.baseline_ratio`. 없으면 평소 대비를 만들지 않습니다(`baseline: null`). */
  baselineConfig?: BaselineConfig;
  /** 그날 전날부터 `baselineConfig.days`일에 걸친 활동 요약 묶음. 날짜마다 그날 안의 1분만 셉니다. */
  pastActivityBatches?: readonly DailyActivityBatch[];
}

export interface ActivitySummary {
  postureMinutes: NonNullable<DailyReportContent["activity"]["postureMinutes"]>;
  /** 사람이 보인 카메라의 표시 이름. 사람이 보인 분이 많은 순서입니다. */
  where: string[];
  /** 카메라(기기 ID)별 활동 시간(분). 같은 1분은 한 카메라에만 셉니다. */
  activeMinutes: ReadonlyMap<string, number>;
  /** 한국 시간 시(0~23)별 활동량. 자료가 있는 1분들의 `activityIndex` 평균이고, 자료가 없는 시는 없습니다. */
  hourlyActivity: ReadonlyMap<number, number>;
}

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const Buckets = z.array(ActivityBucket);

const SEC_PER_MINUTE = 60;

/**
 * 1분 칸이 60초를 넘지 않게 자릅니다. 서버가 받을 때 막지만(#386 검토 1), 그 전에 저장된 값이나 잘못 들어온 값이
 * 보고서 시간을 부풀리지 않게 합니다. 서 있음 → 앉음 → 누움 → 화면에 없음 순서로 남은 초만큼만 셉니다.
 */
function clampBucket(bucket: ActivityBucket): ActivityBucket {
  let left = SEC_PER_MINUTE;
  const take = (value: number) => {
    const used = Math.min(value, left);
    left -= used;
    return used;
  };
  const standingSec = take(bucket.standingSec);
  const sittingSec = take(bucket.sittingSec);
  const lyingSec = take(bucket.lyingSec);
  const absentSec = take(bucket.absentSec);
  return { standingSec, sittingSec, lyingSec, absentSec, activityIndex: bucket.activityIndex };
}

const visibleSec = (bucket: ActivityBucket): number => bucket.standingSec + bucket.sittingSec + bucket.lyingSec;

/**
 * 활동 요약 묶음을 한국 시간 그날(00:00~24:00)의 자세별 시간과 카메라 위치 목록으로 모읍니다(명세 03 F-DET-06 3번).
 * 같은 1분을 여러 카메라가 봤으면 사람이 보인 시간(서 있음+앉음+누움)이 가장 긴 카메라 1대의 값만 그 1분의 자세 시간으로 씁니다.
 * 그 1분은 그 카메라의 활동 시간입니다. 어느 카메라에도 사람이 보이지 않은 1분은 "화면에 없음"만 늘어납니다.
 * 시간이 같으면 기기 번호 순서로 앞의 카메라를 고릅니다(같은 입력이면 같은 결과). 자료가 없는 1분은 어느 쪽에도 넣지 않습니다.
 */
export function summarizeActivity(date: string, batches: readonly DailyActivityBatch[]): ActivitySummary {
  const dayStart = new Date(`${date}T00:00:00+09:00`).getTime();
  const dayEnd = dayStart + DAY_MS;
  /** 1분(분 단위 시각) → 카메라별 칸. 같은 카메라의 같은 1분이 두 번 오면 처음 것만 씁니다. */
  const minutes = new Map<number, Map<string, ActivityBucket>>();
  const labels = new Map<string, string>();
  for (const batch of batches) {
    const parsed = Buckets.safeParse(batch.buckets);
    if (!parsed.success) {
      continue;
    }
    labels.set(batch.deviceId, batch.cameraLabel);
    parsed.data.forEach((bucket, index) => {
      const at = Math.floor(batch.hourStart.getTime() / MINUTE_MS) * MINUTE_MS + index * MINUTE_MS;
      if (at < dayStart || at >= dayEnd) {
        return;
      }
      const byCamera = minutes.get(at) ?? new Map<string, ActivityBucket>();
      if (!byCamera.has(batch.deviceId)) {
        byCamera.set(batch.deviceId, clampBucket(bucket));
      }
      minutes.set(at, byCamera);
    });
  }

  const sec = { standing: 0, sitting: 0, lying: 0, absent: 0 };
  const activeMinutes = new Map<string, number>();
  const hours = new Map<number, { sum: number; count: number }>();
  for (const [at, byCamera] of minutes.entries()) {
    let chosen: [string, ActivityBucket] | null = null;
    for (const entry of [...byCamera.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (chosen === null || visibleSec(entry[1]) > visibleSec(chosen[1])) {
        chosen = entry;
      }
    }
    if (chosen === null) {
      continue;
    }
    const [deviceId, bucket] = chosen;
    const hour = Math.floor((at - dayStart) / (60 * MINUTE_MS));
    const total = hours.get(hour) ?? { sum: 0, count: 0 };
    hours.set(hour, { sum: total.sum + bucket.activityIndex, count: total.count + 1 });
    sec.standing += bucket.standingSec;
    sec.sitting += bucket.sittingSec;
    sec.lying += bucket.lyingSec;
    sec.absent += bucket.absentSec;
    if (visibleSec(bucket) > 0) {
      activeMinutes.set(deviceId, (activeMinutes.get(deviceId) ?? 0) + 1);
    }
  }

  const toMinutes = (value: number) => Math.round(value / SEC_PER_MINUTE);
  const where = [...activeMinutes.entries()]
    .sort(([a, am], [b, bm]) => bm - am || a.localeCompare(b))
    .map(([deviceId]) => labels.get(deviceId) as string)
    .filter((label, index, all) => all.indexOf(label) === index);
  return {
    postureMinutes: { standing: toMinutes(sec.standing), sitting: toMinutes(sec.sitting), lying: toMinutes(sec.lying), absent: toMinutes(sec.absent) },
    where,
    activeMinutes,
    hourlyActivity: new Map([...hours].map(([hour, { sum, count }]) => [hour, Math.min(1, sum / count)])),
  };
}

export const SERVICE_NAMES: Record<string, string> = {
  VISIT: "안전지원-안부확인-방문 안부확인",
  PHONE: "안전지원-안부확인-전화 안부확인",
};
const DEFAULT_SERVICE_NAME = "안전지원-안부확인";

/** 값이 여러 안부확인에 걸리면 더 주의할 값을 고릅니다(앞쪽이 우선). 값이 하나도 없으면 `NO_RECORD`. */
function worst<T extends string>(values: ReadonlyArray<string | null>, order: readonly T[]): T | typeof NO_RECORD {
  for (const candidate of order) {
    if (values.includes(candidate)) {
      return candidate;
    }
  }
  return NO_RECORD;
}

const minutesOf = (time: string | null): number | null => {
  const match = time ? /^(\d{2}):(\d{2})/.exec(time) : null;
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};

function durationMin(start: string | null, end: string | null): number | null {
  const from = minutesOf(start);
  const to = minutesOf(end);
  return from !== null && to !== null && to >= from ? to - from : null;
}

export function overallStatus(logs: readonly DailyVisitLog[]): DailyReportContent["overallStatus"] {
  const counts = logs.map((log) => log.mealCount).filter((count): count is number => count !== null);
  return {
    activity: NO_RECORD,
    health: worst(logs.map((log) => log.health), ["ABNORMAL", "CAUTION", "GOOD"] as const) as DailyReportContent["overallStatus"]["health"],
    meal: worst(logs.map((log) => log.mealStatus), ["SKIPPED", "CONFIRMED", "UNKNOWN"] as const) as DailyReportContent["overallStatus"]["meal"],
    mealCount: counts.length > 0 ? counts.reduce((sum, count) => sum + count, 0) : null,
    medication: worst(logs.map((log) => log.medication), ["MISSED", "TAKEN", "NOT_APPLICABLE", "UNKNOWN"] as const) as DailyReportContent["overallStatus"]["medication"],
    emotion: worst(logs.map((log) => log.emotion), ["CRISIS_MENTION", "DEPRESSED_LONELY", "STABLE"] as const) as DailyReportContent["overallStatus"]["emotion"],
  };
}

export function serviceNameOf(serviceType: string | null): string {
  return (serviceType && SERVICE_NAMES[serviceType]) || DEFAULT_SERVICE_NAME;
}

/** AI가 쓴 문장의 근거(basis)가 입력에 있는 ID인지 봅니다. 근거가 비었거나 없는 ID가 하나라도 있으면 그 문장만 버립니다(부록 B 248번, 생성 규칙 2). */
function hasValidBasis(basis: readonly string[], allowed: ReadonlySet<string>): boolean {
  return basis.length > 0 && basis.every((id) => allowed.has(id));
}

/**
 * 사건 줄은 사건마다 다른 사실(시각·상태·처리)이고 가동률 줄은 카메라마다 다른 사실(카메라 이름·비율)이라, AI 문장 하나로 덮지 않습니다(AI는 카메라 이름과 비율을 모릅니다).
 * 누움 증가 줄도 AI가 모르는 평균·배수를 담아 코드 문장 그대로 둡니다(#189).
 */
const CODE_TEXT_ONLY: ReadonlySet<AnomalyCode> = new Set<AnomalyCode>(["INCIDENT_TODAY", "LOW_UPTIME", "LYING_DOUBLED"]);

/** 비교 기간의 날짜마다 자세별 시간. 그날 활동 요약 묶음이 없으면 `null`입니다. 전날 23시대에 시작한 묶음도 그날 몫이 있어 한 시간 앞부터 고릅니다. */
function pastPostures(date: string, days: number, batches: readonly DailyActivityBatch[]) {
  return baselineDates(date, days).map((day) => {
    const dayStart = new Date(`${day}T00:00:00+09:00`).getTime();
    const own = batches.filter((batch) => batch.hourStart.getTime() > dayStart - HOUR_MS && batch.hourStart.getTime() < dayStart + DAY_MS);
    return own.length === 0 ? null : summarizeActivity(day, own).postureMinutes;
  });
}

export interface BuildResult {
  content: DailyReportContent;
  anomalies: DetectedAnomaly[];
}

/** `ai`가 `null`이면 AI 생성 실패로 보고 코드가 채운 부분만 담고 `AI_GENERATION_FAILED`를 붙입니다. */
export function buildDailyReportContent(input: DailyReportInput, ai: DailyReportLlmOutput | null, restore: (text: string) => string = (text) => text): BuildResult {
  const { date, visitLogs, incidents } = input;
  const activity = summarizeActivity(date, input.activityBatches ?? []);
  const postureMinutes = (input.activityBatches ?? []).length === 0 ? null : activity.postureMinutes;
  const compared = input.baselineConfig
    ? compareWithBaseline({ todayLyingMinutes: postureMinutes?.lying ?? null, pastDays: pastPostures(date, input.baselineConfig.days, input.pastActivityBatches ?? []), config: input.baselineConfig })
    : { baseline: null, lyingDoubled: null };
  const anomalies = detectAnomalies({ date, visitLogs, incidents, aiFailed: ai === null, cameras: input.cameras, lowUptimePct: input.lowUptimePct, lyingDoubled: compared.lyingDoubled });
  const allowedBasis = new Set<string>([...visitLogs.map((log) => log.id), ...incidents.map((incident) => incident.id)]);
  const aiSummaries = new Map((ai?.visitLogSummaries ?? []).map((entry) => [entry.visitLogId, entry.text.trim()]));
  const aiAnomalyText = new Map<AnomalyCode, string>();
  for (const entry of ai?.anomalyTexts ?? []) {
    if (entry.text.trim() !== "" && hasValidBasis(entry.basis, allowedBasis) && !aiAnomalyText.has(entry.code)) {
      aiAnomalyText.set(entry.code, restore(entry.text.trim()));
    }
  }
  const services = [...new Set(visitLogs.map((log) => serviceNameOf(log.serviceType)))];

  const content: DailyReportContent = {
    header: {
      who: input.recipientName,
      when: date,
      where: activity.where,
      what: `일일 케어 리포트 (안부확인 ${visitLogs.length}건, 사건 ${incidents.length}건)`,
      how: services.length > 0 ? services.join(", ") : "안부확인 기록 없음",
      why: "그날 확정된 안부확인 기록과 당일 사건을 모아 검토할 수 있게 정리합니다.",
    },
    summaryLine: ai
      ? { text: restore(ai.summaryLine.trim()), source: "AI" }
      : { text: "AI 요약을 만들지 못했습니다. 아래 기록을 직접 확인해 주세요.", source: "AUTO" },
    overallStatus: overallStatus(visitLogs),
    activity: {
      // 그날 활동 요약 묶음이 하나도 없으면 "0분"이 아니라 `null`(기록 없음)입니다. 묶음이 있으면 0분도 숫자로 둡니다(#389, 부록 B 358번).
      postureMinutes,
      byCamera: (input.cameras ?? []).map((camera) => ({
        deviceId: camera.deviceId,
        label: camera.label,
        activeMinutes: activity.activeMinutes.get(camera.deviceId) ?? 0,
        uptimePct: Math.round((camera.uptimeRatio ?? 0) * 100),
        detectableMinutes: camera.detectableMinutes,
      })),
      hourly: [],
      baseline: compared.baseline,
    },
    visitLogs: visitLogs.map((log) => {
      const aiText = aiSummaries.get(log.id);
      const memo = log.memo?.trim();
      return {
        visitLogId: log.id,
        serviceName: serviceNameOf(log.serviceType),
        startTime: log.startTime,
        endTime: log.endTime,
        durationMin: durationMin(log.startTime, log.endTime),
        workSummary: aiText ? { text: restore(aiText), source: "AI" as const } : memo ? { text: memo, source: "INPUT" as const } : { text: "메모 없음", source: "AUTO" as const },
      };
    }),
    anomalies: anomalies.map((anomaly) => ({
      code: anomaly.code,
      at: anomaly.at,
      refType: anomaly.refType,
      refId: anomaly.refId,
      text: CODE_TEXT_ONLY.has(anomaly.code) ? anomaly.text : (aiAnomalyText.get(anomaly.code) ?? anomaly.text),
    })),
    incidents: incidents.map((incident) => ({
      incidentId: incident.id,
      displayNo: incident.displayNo,
      type: incident.type,
      outcome: incident.outcome,
      reportId: incident.reportId,
      detectedAt: kstIsoString(incident.detectedAt),
      status: incident.status,
      handling: incident.handling,
    })),
    recommendations: (ai?.recommendations ?? [])
      .filter((entry) => entry.text.trim() !== "" && hasValidBasis(entry.basis, allowedBasis))
      .map((entry) => ({ text: restore(entry.text.trim()), basis: entry.basis })),
    guardian: { summaryLine: "", recommendations: [] },
  };
  return { content, anomalies };
}

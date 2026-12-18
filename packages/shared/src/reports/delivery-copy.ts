import type { DailyReportContent, IncidentHandling, IncidentReportContent, IncidentType, SourcedText } from "@ai-care/contracts";
import { NO_RECORD } from "@ai-care/contracts";
import { SERVICE_NAMES, serviceNameOf } from "./daily-content.js";
import { GUARDIAN_FALLBACK_TEXT } from "./fallback-text.js";

// 원본 보고서에서 기관용·보호자용 전달본을 만드는 고정 규칙 (명세 04 F-RPT-07, F-RPT-03 표, 이슈 #140). LLM을 부르지 않습니다.
// 모두 허용 목록 방식입니다. 넣을 필드를 하나씩 옮겨 적으므로 원본에 필드가 늘어도 전달본에는 나타나지 않습니다.
// 필드를 넣으려면 이 파일만 고칩니다. 원본을 통째로 펼쳐 담는 코드(`...content`)를 쓰지 않습니다.
//
// 보호자용 허용 목록(부록 B 15번)과 일일 리포트 기관용 항목(40번)은 보안 확인 전입니다.

/** 기관 정보. 연락처는 담당자 개인 번호가 아니라 기관 대표 번호입니다. */
export interface DeliveryAgency {
  name: string;
  phone: string | null;
}

/** 보호자용의 날짜와 성명. 본문 머리말(`header`)은 자유 문장이라 가동률·담당자 이름이 섞일 수 있어 보고서 행과 대상자에서 받습니다. */
export interface DeliverySubject {
  /** `reports.report_date` */
  date: string;
  recipientName: string;
}

/** 검토 기록(구성 8)에서 기관용에 넣는 것. */
export interface DeliveryReview {
  approvedByName: string;
  approvedAt: string;
}

export interface GuardianCopyResult<T> {
  copy: T;
  /** 원본에는 있지만 보호자용에서 뺀 항목 이름. 미리 보기(`SW-034`)에서 검토자에게만 보여 줍니다. 보호자에게 보내지 않습니다. */
  omitted: string[];
}

// ── 일일 리포트 ────────────────────────────────────────────────────────

type OverallStatus = DailyReportContent["overallStatus"];

export interface GuardianDailyCopy {
  date: string;
  recipientName: string;
  summaryLine: string;
  overallStatus: {
    activity: string;
    health: OverallStatus["health"];
    meal: OverallStatus["meal"];
    medication: OverallStatus["medication"];
    /** 위기 언급은 `NEEDS_CHECK`("확인 필요")로만 나갑니다. */
    emotion: Exclude<OverallStatus["emotion"], "CRISIS_MENTION"> | "NEEDS_CHECK";
  };
  activity: {
    postureMinutes: { standing: number; sitting: number; lying: number; absent: number };
    hourly: { hour: number; activityIndex: number }[];
  };
  visitLogs: { serviceName: string; startTime: string | null; endTime: string | null }[];
  incidents: { type: IncidentType; detectedAt: string | null; handling: IncidentHandling | null }[];
  recommendations: string[];
  agency: DeliveryAgency;
}

export interface AgencyDailyCopy {
  header: DailyReportContent["header"];
  summaryLine: SourcedText;
  overallStatus: OverallStatus;
  activity: DailyReportContent["activity"];
  visitLogs: DailyReportContent["visitLogs"];
  anomalies: DailyReportContent["anomalies"];
  incidents: DailyReportContent["incidents"];
  recommendations: DailyReportContent["recommendations"];
  review: DeliveryReview;
}

const pickAgency = (agency: DeliveryAgency): DeliveryAgency => ({ name: agency.name, phone: agency.phone });

const pickPostureValue = (minutes: NonNullable<DailyReportContent["activity"]["postureMinutes"]>) => ({
  standing: minutes.standing,
  sitting: minutes.sitting,
  lying: minutes.lying,
  absent: minutes.absent,
});

/** 묶음이 없는 날은 `null`("기록 없음")을 그대로 둡니다. */
const pickPosture = (minutes: DailyReportContent["activity"]["postureMinutes"]) => (minutes === null ? null : pickPostureValue(minutes));

const pickSourced = (value: SourcedText): SourcedText => ({ text: value.text, source: value.source });

/** 서비스명은 코드가 정한 값만 냅니다. 그 밖의 문자열은 기본 이름으로 바꿉니다. */
const safeServiceName = (name: string): string => (Object.values(SERVICE_NAMES).includes(name) ? name : serviceNameOf(null));

type Rule<T> = readonly [label: string, present: (content: T) => boolean];

const omittedOf = <T>(content: T, rules: readonly Rule<T>[]): string[] => rules.filter(([, present]) => present(content)).map(([label]) => label);

const DAILY_OMISSIONS: readonly Rule<DailyReportContent>[] = [
  ["머리말의 위치·방법 설명", () => true],
  ["담당자용 요약 문장", (c) => c.summaryLine.text !== ""],
  ["식사 횟수", (c) => c.overallStatus.mealCount !== null],
  ["정서 상세(위기 언급)", (c) => c.overallStatus.emotion === "CRISIS_MENTION"],
  ["카메라별 활동 시간·가동률", (c) => c.activity.byCamera.length > 0],
  ["평소 대비", (c) => c.activity.baseline !== null],
  ["안부확인 업무내용(생활지원사 메모)", (c) => c.visitLogs.length > 0],
  ["이상 징후", (c) => c.anomalies.length > 0],
  ["사건 번호·결과 분류·보고서 연결", (c) => c.incidents.length > 0],
  ["담당자용 권고 문장과 근거", (c) => c.recommendations.length > 0],
];

export function toGuardianDailyCopy(content: DailyReportContent, subject: DeliverySubject, agency: DeliveryAgency): GuardianCopyResult<GuardianDailyCopy> {
  const status = content.overallStatus;
  const copy: GuardianDailyCopy = {
    date: subject.date,
    recipientName: subject.recipientName,
    summaryLine: content.guardian.summaryLine.trim() || GUARDIAN_FALLBACK_TEXT,
    overallStatus: {
      activity: status.activity || NO_RECORD,
      health: status.health,
      meal: status.meal,
      medication: status.medication,
      emotion: status.emotion === "CRISIS_MENTION" ? "NEEDS_CHECK" : status.emotion,
    },
    activity: {
      // 보호자 사본의 형식은 이 이슈에서 바꾸지 않으므로 묶음이 없는 날은 예전처럼 네 값 0으로 둡니다.
      postureMinutes: pickPosture(content.activity.postureMinutes) ?? { standing: 0, sitting: 0, lying: 0, absent: 0 },
      hourly: content.activity.hourly.map((entry) => ({ hour: entry.hour, activityIndex: entry.activityIndex })),
    },
    visitLogs: content.visitLogs.map((log) => ({ serviceName: safeServiceName(log.serviceName), startTime: log.startTime, endTime: log.endTime })),
    incidents: content.incidents.map((incident) => ({ type: incident.type, detectedAt: incident.detectedAt ?? null, handling: incident.handling ?? null })),
    recommendations: [...content.guardian.recommendations],
    agency: pickAgency(agency),
  };
  return { copy, omitted: omittedOf(content, DAILY_OMISSIONS) };
}

/** 기관용은 구성 0~7과 승인자·승인 시각입니다. 일일 리포트 본문에는 상세 주소가 없습니다. */
export function toAgencyDailyCopy(content: DailyReportContent, review: DeliveryReview): AgencyDailyCopy {
  const { header, overallStatus, activity } = content;
  return {
    header: { who: header.who, when: header.when, where: [...header.where], what: header.what, how: header.how, why: header.why },
    summaryLine: pickSourced(content.summaryLine),
    overallStatus: {
      activity: overallStatus.activity,
      health: overallStatus.health,
      meal: overallStatus.meal,
      mealCount: overallStatus.mealCount,
      medication: overallStatus.medication,
      emotion: overallStatus.emotion,
    },
    activity: {
      postureMinutes: pickPosture(activity.postureMinutes),
      byCamera: activity.byCamera.map((camera) => ({
        deviceId: camera.deviceId,
        label: camera.label,
        activeMinutes: camera.activeMinutes,
        uptimePct: camera.uptimePct,
        detectableMinutes: camera.detectableMinutes,
      })),
      hourly: activity.hourly.map((entry) => ({ hour: entry.hour, activityIndex: entry.activityIndex })),
      baseline:
        activity.baseline === null
          ? null
          : { days: activity.baseline.days, postureMinutesAvg: pickPostureValue(activity.baseline.postureMinutesAvg), lyingRatio: activity.baseline.lyingRatio },
    },
    visitLogs: content.visitLogs.map((log) => ({
      visitLogId: log.visitLogId,
      serviceName: log.serviceName,
      startTime: log.startTime,
      endTime: log.endTime,
      durationMin: log.durationMin,
      workSummary: pickSourced(log.workSummary),
    })),
    anomalies: content.anomalies.map((anomaly) => ({ code: anomaly.code, at: anomaly.at, refType: anomaly.refType, refId: anomaly.refId, text: anomaly.text })),
    incidents: content.incidents.map((incident) => ({
      incidentId: incident.incidentId,
      displayNo: incident.displayNo,
      type: incident.type,
      outcome: incident.outcome,
      reportId: incident.reportId,
      ...(incident.detectedAt === undefined ? {} : { detectedAt: incident.detectedAt }),
      ...(incident.status === undefined ? {} : { status: incident.status }),
      ...(incident.handling === undefined ? {} : { handling: incident.handling }),
    })),
    recommendations: content.recommendations.map((entry) => ({ text: entry.text, basis: [...entry.basis] })),
    review: { approvedByName: review.approvedByName, approvedAt: review.approvedAt },
  };
}

// ── 사건 보고서 (F-RPT-03 표) ───────────────────────────────────────────
// 원본의 안쪽 필드는 `accident`(4)만 정해져 있습니다. 아래에서 읽는 다른 필드 이름은 사건 보고서 생성(#159)이 맞춰 씁니다.
// - `recipient`: `name`, `birthDate`, `gender`, `addressRegion`(읍·면·동까지), `benefitType`, `serviceStartDate`, `careGroup`, `isSpecializedSupport`
// - `guardian`: `summaryLine`(쉬운 말 요약), `planSummary`(향후 계획 요약)

const AGENCY_RECIPIENT_FIELDS = [
  "name",
  "birthDate",
  "gender",
  "addressRegion",
  "benefitType",
  "serviceStartDate",
  "careGroup",
  "isSpecializedSupport",
] as const;

export type AgencyIncidentCopy = Omit<IncidentReportContent, "guardian">;

export interface GuardianIncidentCopy {
  summaryLine: string;
  agency: DeliveryAgency;
  recipientName: string | null;
  detectedAt: string;
  place: string | null;
  handling: IncidentHandling | null;
  planSummary: string | null;
}

const textOf = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);

/**
 * 구성 0~7을 담고 보호자용 문장은 뺍니다. 대상자 인적사항(2)은 정해진 필드만 옮겨 상세 주소가 들어가지 않습니다.
 * 나머지 구역은 안쪽 필드가 아직 정해지지 않아 그대로 담습니다. #159는 그 구역에 상세 주소를 넣지 않습니다.
 */
export function toAgencyIncidentCopy(content: IncidentReportContent): AgencyIncidentCopy {
  const accident = content.accident;
  const source = content.recipient as Record<string, unknown>;
  const recipient: Record<string, unknown> = {};
  for (const field of AGENCY_RECIPIENT_FIELDS) {
    if (source[field] !== undefined) {
      recipient[field] = source[field];
    }
  }
  return {
    summary: content.summary,
    agency: content.agency,
    recipient,
    environment: content.environment,
    accident: {
      accidentTypes: [...accident.accidentTypes],
      place: accident.place,
      occurredAt: accident.occurredAt,
      cause: accident.cause,
      foundAt: accident.foundAt,
      foundBy: accident.foundBy,
      timeline: [...accident.timeline],
      actions: [...accident.actions],
      plan: accident.plan === null ? null : pickSourced(accident.plan),
      hospital: accident.hospital,
      guardianContactResult: accident.guardianContactResult,
    },
    evidence: content.evidence,
    judgement: content.judgement,
    result: content.result,
  };
}

const INCIDENT_OMISSIONS: readonly Rule<IncidentReportContent>[] = [
  ["담당자용 6하원칙 요약", () => true],
  ["성명 외 대상자 인적사항", () => true],
  ["생활환경·비상연락망", () => true],
  ["사고 원인·시간대별 상세내용·병원·보호자 연락 결과", () => true],
  ["감지 근거", () => true],
  ["담당자 판단·내부 메모", () => true],
  ["결과 확인", () => true],
];

/**
 * 조치 현황은 본문의 `accident.actions`(담당자 메모가 섞일 수 있음) 대신 호출하는 쪽이 `decideIncidentHandling`으로 고른 값을 받습니다.
 */
export function toGuardianIncidentCopy(
  content: IncidentReportContent,
  agency: DeliveryAgency,
  handling: IncidentHandling | null,
): GuardianCopyResult<GuardianIncidentCopy> {
  const guardian = content.guardian as Record<string, unknown>;
  const recipient = content.recipient as Record<string, unknown>;
  const copy: GuardianIncidentCopy = {
    summaryLine: textOf(guardian.summaryLine) ?? GUARDIAN_FALLBACK_TEXT,
    agency: pickAgency(agency),
    recipientName: textOf(recipient.name),
    detectedAt: content.accident.occurredAt,
    place: content.accident.place,
    handling,
    planSummary: textOf(guardian.planSummary),
  };
  return { copy, omitted: omittedOf(content, INCIDENT_OMISSIONS) };
}

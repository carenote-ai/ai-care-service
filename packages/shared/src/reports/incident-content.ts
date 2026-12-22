import type { ActionType, CloseMethod, IncidentOutcome, IncidentReportContent, IncidentReportSupplement, IncidentType, RecheckResult, TimelineEntry } from "@ai-care/contracts";
import { NO_RECORD } from "@ai-care/contracts";
import { CLOSE_METHOD_LABEL } from "../incident/notification-templates.js";
import { INCIDENT_HANDLING_LABEL, REPORT_INCIDENT_TYPE_LABEL, kstIsoString, type IncidentHandlingInput, decideIncidentHandling } from "./incident-handling.js";

// 사건 보고서 본문 `reports.content`의 코드가 채우는 부분 (명세 04 F-RPT-03 표, 부록 B 216번, 이슈 #159). DB를 읽지 않는 순수 함수입니다.
// 4번(`accident`) 말고는 안쪽 모양이 명세에 없어, 검토 화면과 PDF가 값만 보여 줘도 읽히도록 한국어 문장·낱말로 채웁니다.
// 상세 주소(`address_detail_enc`)는 읽지 않습니다. 사람이 쓴 글(생활환경, 조치 메모, 타임라인 메모, 보완 입력 칸)은 `mask`를 거쳐 주소·전화번호를 지웁니다.
// 비상연락망은 넣지 않습니다: 정기 워커는 `contact` 암호문을 풀지 않고, 전화번호를 본문(평문 jsonb)에 두지 않습니다(PR 본문).

export const INCIDENT_CONTACTS_NOTE = "비상연락처는 대상자 정보에서 확인해 주세요.";

export const INCIDENT_FOUND_BY = "시스템 자동 감지";

/** 사고유형. 낙상의 두 가지 동시 체크는 원문 확인 전 가정입니다(#9, F-RPT-03). 도움 요청·누움의 "기타" 문구는 `[제안]`입니다. */
export const ACCIDENT_TYPES: Record<IncidentType, readonly string[]> = {
  FALL: ["위기 예방(대응) 사례", "기타(낙상 의심)"],
  HELP_REQUEST: ["위기 예방(대응) 사례", "기타(도움 요청)"],
  LYING_LONG: ["위기 예방(대응) 사례", "기타(장시간 누움)"],
};

const BENEFIT_LABEL: Record<string, string> = { BASIC: "기초", NEAR_POOR: "차상위", GENERAL: "일반" };
const CARE_GROUP_LABEL: Record<string, string> = { INTENSIVE: "중점", GENERAL: "일반", POST_DISCHARGE: "퇴원후" };
const GENDER_LABEL: Record<string, string> = { F: "여", FEMALE: "여", M: "남", MALE: "남" };
const OUTCOME_LABEL: Record<IncidentOutcome, string> = { REAL_FALL: "실제 낙상", FALSE_ALARM: "오탐", OTHER: "기타" };
const FALSE_ALARM_REASON_LABEL: Record<string, string> = { SIT_OR_LIE: "앉기·눕기 동작", PICK_UP: "물건 줍기", CAMERA_BLOCKED: "카메라 가림", OTHER: "기타" };
const ACTION_LABEL: Record<ActionType, string> = { ON_SITE: "현장 대응", FALSE_ALARM: "오탐", CALL_119: "119 신고(모의)", ESCALATE_CHAIN: "다음 담당자에게 알림" };
const RECHECK_LABEL: Record<RecheckResult, string> = { DANGER_PERSISTS: "위험 지속", RECOVERED: "회복", UNKNOWN: "확인 불가" };
const RECEIVER_LABEL: Record<string, string> = { CARE_WORKER: "생활지원사", SOCIAL_WORKER: "사회복지사", GUARDIAN: "보호자", ADMIN: "관리자" };
const TIMELINE_TEXT: Record<TimelineEntry["kind"], string> = {
  DETECTED: "감지",
  LATE_RECORD: "늦게 도착한 기록",
  PUSH_SENT: "알림 발송",
  PUSH_DELIVERED: "알림 도착",
  PUSH_READ: "알림 열람",
  PUSH_FAILED: "알림 실패",
  STEP_CHANGED: "단계 변경",
  RECHECK: "재확인",
  UNOBSERVED: "상태 확인 불가",
  CALL_HOLD: "신고 보류",
  RECOVERED: "회복 확인",
  RESUMED: "다시 알림",
  HELP_REQUESTED: "도움 요청",
  SELF_CHECK: "본인 확인",
  ESCALATED_119: "119 신고(모의)",
  CALL_ACCEPTED: "119 접수(모의)",
  CALL_FAILED: "119 접수 실패(모의)",
  ACTION: "담당자 조치",
  CONTACT_VIEW_EXTENDED: "열람 연장",
  DISPATCH_CHECK: "도착 확인",
  CLOSE_CHECK: "종료 뒤 확인",
  OUTCOME: "결과 분류",
  NOTE: "메모",
  CLOSED: "종료",
};

/** 본문에 적는 한국 시간 `YYYY-MM-DD HH:mm`. */
export const kstDateTimeLabel = (at: Date): string => kstIsoString(at).slice(0, 16).replace("T", " ");

/** 타임라인 한 줄의 글. 시각은 `at`에 따로 두므로 적지 않습니다. 메모(`NOTE`)는 담당자가 쓴 글을 붙이므로 부르는 쪽이 `mask`를 거칩니다. */
export function timelineText(entry: TimelineEntry): string {
  const detail = entry.detail;
  const extra: string[] = [];
  if (typeof detail.step === "number") extra.push(`${detail.step}차`);
  if (typeof detail.receiverRole === "string") extra.push(RECEIVER_LABEL[detail.receiverRole] ?? detail.receiverRole);
  if (entry.kind === "DETECTED" && typeof detail.deviceLabel === "string") extra.push(detail.deviceLabel);
  if (typeof detail.actionType === "string") extra.push(ACTION_LABEL[detail.actionType as ActionType] ?? detail.actionType);
  if (typeof detail.outcome === "string") extra.push(OUTCOME_LABEL[detail.outcome as IncidentOutcome] ?? detail.outcome);
  if (entry.kind === "RECHECK" && typeof detail.result === "string") extra.push(RECHECK_LABEL[detail.result as RecheckResult] ?? detail.result);
  if (entry.kind === "NOTE" && typeof detail.text === "string" && detail.text.trim() !== "") extra.push(detail.text.trim());
  return [TIMELINE_TEXT[entry.kind], ...extra].join(" · ");
}

export interface IncidentResultSource {
  isTest: boolean;
  outcome: IncidentOutcome | null;
  falseAlarmReason: string | null;
  closeMethod: CloseMethod | null;
  closedAt: Date | null;
  /** 끝낸 사람 이름. 사람 없이 끝났으면 `null` */
  closerName: string | null;
}

/**
 * 구성 7 결과 확인. 결과 분류는 보고서를 만든 뒤에 저장되기도 해(F-INC-04), 검토 대기 중에 저장하면 이 함수로 다시 채웁니다.
 */
export function buildIncidentResult(source: IncidentResultSource): Record<string, string> {
  return {
    outcome: source.outcome ? OUTCOME_LABEL[source.outcome] : "분류 전",
    ...(source.falseAlarmReason ? { falseAlarmReason: FALSE_ALARM_REASON_LABEL[source.falseAlarmReason] ?? source.falseAlarmReason } : {}),
    testMark: source.isTest ? "테스트 사건" : "실제 사건",
    closedBy: `${source.closerName ?? "자동"}${source.closeMethod ? ` (${CLOSE_METHOD_LABEL[source.closeMethod]})` : ""}`,
    closedAt: source.closedAt ? kstDateTimeLabel(source.closedAt) : NO_RECORD,
  };
}

/** 구성 5의 낙상 특징값 기준(설정 `fall.*`). */
export interface EvidenceThresholds {
  hip_drop_ratio: number;
  hip_drop_window_sec: number;
  torso_change_deg: number;
  torso_change_window_sec: number;
  still_after_lying_sec: number;
  time_context_weight: number;
  weight_hip_drop: number;
  weight_torso_change: number;
  weight_box_flip: number;
  weight_still: number;
}

const round = (value: number): number => Math.round(value * 100) / 100;

/** 특징마다 "측정 · 기준 · 점수" 한 줄. 판정 규칙은 서버 재계산(`recomputeFallScore`, F-DET-02 표)과 같습니다. 기준이 없으면(시드 예시) 줄을 만들지 않습니다. */
function featureLines(features: unknown, fall: EvidenceThresholds | null): string[] {
  if (fall === null) return [];
  const f = (typeof features === "object" && features !== null ? features : {}) as Record<string, unknown>;
  const num = (key: string): number | null => (typeof f[key] === "number" ? (f[key] as number) : null);
  const lines: string[] = [];
  const hip = num("hipDropSpeed");
  if (hip !== null) {
    const limit = fall.hip_drop_ratio / fall.hip_drop_window_sec;
    lines.push(`엉덩이 하강 속도: 측정 ${hip} 신체 길이/초 · 기준 ${round(limit)} 초과 · 점수 ${hip > limit ? fall.weight_hip_drop : 0}`);
  }
  const deg = num("torsoAngleChangeDeg");
  const sec = num("torsoAngleChangeSec");
  if (deg !== null && sec !== null) {
    const isMet = deg >= fall.torso_change_deg && sec <= fall.torso_change_window_sec;
    lines.push(`몸통 각도 변화: 측정 ${deg}°/${sec}초 · 기준 ${fall.torso_change_deg}° 이상, ${fall.torso_change_window_sec}초 안 · 점수 ${isMet ? fall.weight_torso_change : 0}`);
  }
  if (typeof f.boxRatioFlipped === "boolean") {
    lines.push(`사람 영역 가로 전환: ${f.boxRatioFlipped ? "예" : "아니오"} · 점수 ${f.boxRatioFlipped ? fall.weight_box_flip : 0}`);
  }
  const still = num("stillSec");
  if (still !== null) {
    lines.push(`누운 뒤 움직임이 적었던 시간: 측정 ${still}초 · 기준 ${fall.still_after_lying_sec}초 초과 · 점수 ${still > fall.still_after_lying_sec ? fall.weight_still : 0}`);
  }
  return lines;
}

export interface IncidentReportSource {
  agency: { sido: string; sigungu: string; name: string };
  recipient: {
    name: string;
    birthDate: string;
    gender: string;
    addressRegion: string;
    benefitType: string;
    serviceStartDate: string;
    careGroup: string;
    isSpecializedSupport: boolean;
    livingNotes: string | null;
  };
  incident: IncidentResultSource & {
    type: IncidentType;
    status: IncidentHandlingInput["status"];
    recheckResult: RecheckResult | null;
    detectedAt: Date;
    score: number | null;
    features: unknown;
    verification: string | null;
    isEscalated: boolean;
  };
  timeline: TimelineEntry[];
  actions: Array<{ actedAt: Date; actionType: ActionType; closeMethod: CloseMethod | null; memo: string | null }>;
  emergencyTrigger: IncidentHandlingInput["emergencyTrigger"];
  /** 감지한 카메라의 위치 이름과 기기 상태 줄 */
  devices: Array<{ label: string; detectedAt: Date }>;
  /** 구성 5 특징값 기준. 설정 파일을 읽지 않는 시드 예시(#1034)는 특징값이 없어 `null`을 줍니다. */
  fall: EvidenceThresholds | null;
  /** 반려 뒤 보완에서 조치한 담당자가 쓴 입력 칸(#178). 없으면 `null` */
  supplement: IncidentReportSupplement | null;
}

/** LLM이 쓴 문장. 실패한 것은 `null`이고 코드가 만든 문구가 대신합니다. */
export interface IncidentReportTexts {
  original: { what: string; how: string; plan: string } | null;
  guardian: { summaryLine: string; planSummary: string } | null;
}

export function incidentHandlingOf(source: Pick<IncidentReportSource, "incident" | "actions" | "emergencyTrigger">) {
  return decideIncidentHandling({
    status: source.incident.status,
    recheckResult: source.incident.recheckResult,
    emergencyTrigger: source.emergencyTrigger,
    actionTypes: source.actions.map((action) => action.actionType),
  });
}

export function buildIncidentReportContent(source: IncidentReportSource, texts: IncidentReportTexts, mask: (text: string) => string, guardianFallback: string): IncidentReportContent {
  const { agency, recipient, incident } = source;
  const handling = incidentHandlingOf(source);
  const place = source.devices[0]?.label ?? null;
  const detectedIso = kstIsoString(incident.detectedAt);
  const typeLabel = REPORT_INCIDENT_TYPE_LABEL[incident.type];
  const supplement = source.supplement ?? {};
  // 담당자 입력 칸은 사람이 쓴 글이라 `mask`를 거칩니다. 비어 있으면 넣지 않습니다.
  const input = (text: string | undefined): string | null => (text?.trim() ? mask(text.trim()) : null);
  const cause = input(supplement.cause);
  const staffPlan = input(supplement.plan);
  return {
    summary: {
      who: recipient.name,
      when: kstDateTimeLabel(incident.detectedAt),
      where: place ?? NO_RECORD,
      what: texts.original?.what ?? `${typeLabel} 감지`,
      how: texts.original?.how ?? (handling ? INCIDENT_HANDLING_LABEL[handling] : NO_RECORD),
      why: cause ?? "원인 확인 전(담당자 입력)",
    },
    agency: { sido: agency.sido, sigungu: agency.sigungu, name: agency.name },
    recipient: {
      name: recipient.name,
      birthDate: recipient.birthDate,
      gender: GENDER_LABEL[recipient.gender] ?? recipient.gender,
      addressRegion: recipient.addressRegion,
      benefitType: BENEFIT_LABEL[recipient.benefitType] ?? recipient.benefitType,
      serviceStartDate: recipient.serviceStartDate,
      careGroup: CARE_GROUP_LABEL[recipient.careGroup] ?? recipient.careGroup,
      isSpecializedSupport: recipient.isSpecializedSupport,
    },
    environment: {
      livingNotes: recipient.livingNotes?.trim() ? mask(recipient.livingNotes.trim()) : NO_RECORD,
      emergencyContacts: INCIDENT_CONTACTS_NOTE,
    },
    accident: {
      accidentTypes: [...ACCIDENT_TYPES[incident.type]],
      place,
      occurredAt: detectedIso,
      cause,
      foundAt: detectedIso,
      foundBy: INCIDENT_FOUND_BY,
      timeline: source.timeline.map((entry) => ({ at: kstIsoString(new Date(entry.at)), text: entry.source === "INPUT" ? mask(timelineText(entry)) : timelineText(entry) })),
      actions: source.actions.map((action) => ({
        at: kstIsoString(action.actedAt),
        text: [ACTION_LABEL[action.actionType], ...(action.closeMethod ? [CLOSE_METHOD_LABEL[action.closeMethod]] : []), ...(action.memo?.trim() ? [mask(action.memo.trim())] : [])].join(" · "),
      })),
      // 담당자가 쓴 향후 계획이 있으면 AI 문장 대신 씁니다(출처 `[입력]`).
      plan: staffPlan ? { text: staffPlan, source: "INPUT" } : texts.original ? { text: texts.original.plan, source: "AI" } : null,
      hospital: input(supplement.hospital),
      guardianContactResult: input(supplement.guardianContactResult),
    },
    evidence: {
      score: incident.score === null ? NO_RECORD : `의심 점수 ${incident.score}`,
      verification: incident.verification === null ? "서버 확인 대상 아님" : incident.verification === "OK" ? "서버 재계산 일치" : "서버 재계산 불일치",
      features: featureLines(incident.features, source.fall),
      devices: source.devices.map((device) => `${device.label} · ${kstDateTimeLabel(device.detectedAt)} 감지`),
    },
    judgement: {},
    result: buildIncidentResult(incident),
    guardian: {
      summaryLine: texts.guardian?.summaryLine ?? guardianFallback,
      planSummary: texts.guardian?.planSummary || null,
    },
  };
}

// 기관용 전달본(허용 목록 값)을 PDF로 바꿀 HTML로 만듭니다 (명세 04 F-RPT-08). 값을 고르는 일은 `delivery-copy.ts`가 끝냈고 여기서는 옮겨 적기만 합니다.
// 선택지 코드와 시각은 한국어와 한국 시간으로 바꿉니다. 모든 값은 이스케이프합니다. 외부 글꼴·그림·스크립트를 부르지 않습니다.

import { INCIDENT_HANDLING_LABEL, REPORT_INCIDENT_STATUS_LABEL, REPORT_INCIDENT_TYPE_LABEL } from "./incident-handling.js";

export const LABELS: Record<string, string> = {
  header: "개요", who: "누가", when: "언제", where: "어디서", what: "무엇을", how: "어떻게", why: "왜",
  summaryLine: "오늘의 한 줄 요약", summary: "요약", overallStatus: "종합 상태", health: "건강", meal: "식사", mealCount: "식사 횟수",
  medication: "복약", emotion: "정서", activity: "활동", postureMinutes: "자세별 시간(분)", standing: "서 있음", sitting: "앉음", lying: "누움",
  absent: "부재", byCamera: "카메라별", label: "위치", activeMinutes: "활동(분)", uptimePct: "가동률(%)", detectableMinutes: "감지 가능(분)",
  hourly: "시간대별 활동량", hour: "시", activityIndex: "활동량", baseline: "평소 대비", days: "비교 일수", postureMinutesAvg: "평균 자세별 시간(분)",
  lyingRatio: "누움 배율", visitLogs: "안부확인", serviceName: "서비스", startTime: "시작", endTime: "종료", durationMin: "시간(분)",
  workSummary: "업무 내용", anomalies: "이상 징후", incidents: "사건", displayNo: "사건 번호", type: "종류", outcome: "결과 분류",
  detectedAt: "감지 시각", status: "상태", handling: "조치", recommendations: "권고 사항", basis: "근거", review: "검토 기록",
  approvedByName: "승인자", approvedAt: "승인 시각", text: "내용", source: "작성", at: "시각",
  agency: "수행기관", recipient: "대상자 인적사항", name: "성명", birthDate: "생년월일", gender: "성별", addressRegion: "주소(읍·면·동)",
  benefitType: "수급 구분", serviceStartDate: "서비스 시작일", careGroup: "대상 구분", isSpecializedSupport: "특화 지원",
  environment: "생활환경·비상연락망", accident: "사고 경위와 조치", accidentTypes: "사고 유형", place: "장소", occurredAt: "발생 시각",
  cause: "원인", foundAt: "발견 시각", foundBy: "발견자", timeline: "시간대별 상세", actions: "조치 사항", plan: "향후 계획",
  hospital: "병원", guardianContactResult: "보호자 연락 결과", evidence: "감지 근거", judgement: "담당자 판단", result: "결과 확인", phone: "연락처",
  sido: "시·도", sigungu: "시·군·구", livingNotes: "생활환경 일반사항", emergencyContacts: "비상연락망", score: "의심 점수", verification: "서버 확인",
  features: "특징별 측정값·기준·점수", devices: "감지 기기", falseAlarmReason: "오탐 사유", testMark: "테스트 여부", closedBy: "종결자", closedAt: "종결 시각",
};

/** 식별자는 기관에 필요한 값이 아니라 옮기지 않습니다. */
export const SKIPPED_KEYS = new Set(["incidentId", "reportId", "visitLogId", "deviceId", "refId", "refType", "code"]);

/** 칸 이름별 선택지 이름. 표에 없는 값은 그대로 적습니다. */
const VALUE_LABELS: Record<string, Readonly<Record<string, string>>> = {
  health: { GOOD: "양호", CAUTION: "주의", ABNORMAL: "이상" },
  meal: { CONFIRMED: "확인", SKIPPED: "거름", UNKNOWN: "확인 못 함" },
  medication: { TAKEN: "복용", MISSED: "누락", NOT_APPLICABLE: "해당 없음", UNKNOWN: "확인 못 함" },
  emotion: { STABLE: "안정", DEPRESSED_LONELY: "우울·고독", CRISIS_MENTION: "위기 언급" },
  benefitType: { BASIC: "기초", NEAR_POOR: "차상위", GENERAL: "일반" },
  careGroup: { INTENSIVE: "중점", GENERAL: "일반", POST_DISCHARGE: "퇴원후" },
  outcome: { REAL_FALL: "실제 낙상", FALSE_ALARM: "오탐", OTHER: "기타" },
  type: REPORT_INCIDENT_TYPE_LABEL,
  status: REPORT_INCIDENT_STATUS_LABEL,
  handling: INCIDENT_HANDLING_LABEL,
};

const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export function textOf(key: string, value: string): string {
  if (value === "NO_RECORD") return "기록 없음";
  if (DATE_TIME.test(value)) return new Date(Date.parse(value) + 9 * 60 * 60 * 1000).toISOString().slice(0, 16).replace("T", " ");
  return VALUE_LABELS[key]?.[value] ?? value;
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function renderValue(value: unknown, field: string): string {
  // 그날 활동 요약 묶음이 없으면 `postureMinutes`는 `null`입니다(명세 06장 8-1, 부록 B 358번). 다른 칸의 `null`은 "-"입니다.
  if (value === null && field === "postureMinutes") return "기록 없음";
  if (value === null || value === undefined || value === "") return "-";
  if (Array.isArray(value)) {
    return value.length === 0 ? "-" : `<ul>${value.map((item) => `<li>${renderValue(item, field)}</li>`).join("")}</ul>`;
  }
  if (typeof value === "object") {
    const rows = Object.entries(value as Record<string, unknown>)
      .filter(([key]) => !SKIPPED_KEYS.has(key))
      .map(([key, child]) => `<tr><th>${escapeHtml(LABELS[key] ?? key)}</th><td>${renderValue(child, key)}</td></tr>`);
    return rows.length === 0 ? "-" : `<table>${rows.join("")}</table>`;
  }
  if (typeof value === "boolean") return value ? "예" : "아니오";
  return escapeHtml(textOf(field, String(value)));
}

export interface AgencyHtmlInput {
  title: string;
  /** 테스트 사건·보고서면 PDF 첫 줄에 "[테스트]"를 붙입니다. */
  isTest: boolean;
  copy: object;
}

export function renderAgencyReportHtml(input: AgencyHtmlInput): string {
  const title = `${input.isTest ? "[테스트] " : ""}${input.title}`;
  const sections = Object.entries(input.copy as Record<string, unknown>)
    .filter(([key]) => !SKIPPED_KEYS.has(key))
    .map(([key, value]) => `<h2>${escapeHtml(LABELS[key] ?? key)}</h2>${renderValue(value, key)}`);
  return `<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>
body{font-family:"Noto Sans CJK KR","Noto Sans KR","Apple SD Gothic Neo",sans-serif;font-size:11px;line-height:1.5}
h1{font-size:17px}h2{font-size:13px;margin:14px 0 4px}table{border-collapse:collapse;width:100%}
th,td{border:1px solid #888;padding:3px 6px;text-align:left;vertical-align:top}th{width:28%}ul{margin:0;padding-left:16px}
</style></head><body><h1>${escapeHtml(title)}</h1>${sections.join("")}</body></html>`;
}

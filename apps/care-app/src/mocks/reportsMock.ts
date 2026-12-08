// 보고서 목록·상세·승인 mock (이슈 #142 중간발표 범위). 서버(#141)가 할 일을 흉내 냅니다.
// 응답 모양은 `@ai-care/contracts`의 `ReportListItem`·`ReportDetail`·`ReportApprovalResponse`를 그대로 따릅니다.
// - `GET /reports`: 사회복지사만. 이상 소견 건이 위, 그 안에서는 만든 시각이 최신인 것부터. 커서 방식.
// - `GET /reports/{id}`: 사회복지사·생활지원사.
// - `POST /reports/{id}/approval`: 사회복지사만. `PENDING_REVIEW`가 아니면 409 `REPORT_STATUS_CONFLICT`,
//   결과 분류가 없는 사건 보고서는 409 `REPORT_OUTCOME_REQUIRED`(이번 범위에는 결과 분류를 채우는 길이 없어 사건 보고서는 승인되지 않습니다).
import type { DailyReportContent, ErrorCode, IncidentHandling, IncidentOutcome, IncidentStatus, IncidentType, ReportDetail, ReportListItem, Role } from "@ai-care/contracts";

const REPORT_ID = (n: number) => `60000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const RECIPIENT = {
  hong: { id: "10000000-0000-4000-8000-000000000001", name: "홍○○" },
  kim: { id: "10000000-0000-4000-8000-000000000002", name: "김○○" },
  lee: { id: "10000000-0000-4000-8000-000000000003", name: "이○○" },
} as const;

type MockReport = ReportDetail;

function dailyContent(who: string, date: string, overrides: { summary?: string; failed?: boolean } = {}): DailyReportContent {
  const failed = overrides.failed ?? false;
  return {
    header: { who, when: date, where: ["거실", "침실"], what: "일일 케어 리포트", how: "카메라·안부확인 기록", why: "정기 보고" },
    summaryLine: { text: failed ? "" : (overrides.summary ?? "하루 종일 안정적으로 지내셨습니다."), source: "AI" },
    overallStatus: { activity: "보통", health: "GOOD", meal: "CONFIRMED", mealCount: 3, medication: "TAKEN", emotion: "STABLE" },
    activity: {
      postureMinutes: { standing: 180, sitting: 420, lying: 600, absent: 240 },
      byCamera: [],
      hourly: [],
      baseline: null,
    },
    visitLogs: [
      {
        visitLogId: "70000000-0000-4000-8000-000000000001",
        serviceName: "방문 안부확인",
        startTime: "10:00",
        endTime: "10:40",
        durationMin: 40,
        workSummary: { text: failed ? "" : "식사와 복약을 확인했고 말벗을 했습니다.", source: failed ? "INPUT" : "AI" },
      },
    ],
    anomalies: [],
    incidents: [],
    recommendations: failed ? [] : [{ text: "수분 섭취를 권해 주세요.", basis: ["70000000-0000-4000-8000-000000000001"] }],
    guardian: { summaryLine: "", recommendations: [] },
  };
}

const TYPE_TEXT: Record<IncidentType, string> = { FALL: "낙상 의심", HELP_REQUEST: "도움 요청", LYING_LONG: "장시간 누움" };
const TYPE_PREFIX: Record<IncidentType, string> = { FALL: "FALL", HELP_REQUEST: "HELP", LYING_LONG: "LYING" };
const STATUS_TEXT: Partial<Record<IncidentStatus, string>> = { NOTIFYING_1ST: "진행 중", ESCALATED_119: "119 신고됨", RESOLVED: "조치 완료", DISMISSED: "오탐 종료" };
const HANDLING_TEXT: Partial<Record<IncidentHandling, string>> = {
  ON_SITE: "현장 대응",
  FALSE_ALARM: "오탐 처리",
  RECOVERED: "회복 확인",
  CALL_119_HELP_REQUEST: "도움 요청으로 자동 신고",
  CALL_119_NO_RESPONSE: "담당자 무응답으로 자동 신고",
  CALL_119_MANUAL: "담당자 119 신고",
  PENDING: "조치 전",
};

/** 사건이 많은 날(7건). 서버(`detectAnomalies`)처럼 사건마다 "시각 종류 · 상태 · 처리" 한 줄을 이상 징후에 넣습니다. */
function busyDayIncidents(date: string) {
  const rows: Array<[string, IncidentType, IncidentStatus, IncidentHandling, IncidentOutcome | null]> = [
    ["08:12", "FALL", "RESOLVED", "ON_SITE", "REAL_FALL"],
    ["09:40", "FALL", "DISMISSED", "FALSE_ALARM", "FALSE_ALARM"],
    ["11:05", "LYING_LONG", "RESOLVED", "RECOVERED", null],
    ["13:20", "HELP_REQUEST", "ESCALATED_119", "CALL_119_HELP_REQUEST", null],
    ["14:57", "FALL", "ESCALATED_119", "CALL_119_NO_RESPONSE", null],
    ["16:30", "FALL", "RESOLVED", "CALL_119_MANUAL", "OTHER"],
    ["18:45", "FALL", "NOTIFYING_1ST", "PENDING", null],
  ];
  const incidents: DailyReportContent["incidents"] = rows.map(([time, type, status, handling, outcome], i) => ({
    incidentId: `80000000-0000-4000-8000-${String(100 + i).padStart(12, "0")}`,
    displayNo: `${TYPE_PREFIX[type]}-${date.replaceAll("-", "")}-${String(i + 1).padStart(4, "0")}`,
    type,
    outcome,
    reportId: null,
    detectedAt: `${date}T${time}:00+09:00`,
    status,
    handling,
  }));
  const anomalies: DailyReportContent["anomalies"] = rows.map(([time, type, status, handling], i) => ({
    code: "INCIDENT_TODAY",
    at: incidents[i]!.detectedAt!,
    refType: "INCIDENT",
    refId: incidents[i]!.incidentId,
    text: `${time} ${TYPE_TEXT[type]} · ${STATUS_TEXT[status]} · ${HANDLING_TEXT[handling]}`,
  }));
  return { incidents, anomalies };
}

function report(n: number, partial: Partial<MockReport> & Pick<MockReport, "recipient" | "createdAt">): MockReport {
  return {
    id: REPORT_ID(n),
    type: "DAILY",
    status: "PENDING_REVIEW",
    reportDate: "2026-12-09",
    incidentId: null,
    isTest: false,
    hasAnomaly: false,
    isAiGenerationFailed: false,
    isInputChanged: false,
    approvedAt: null,
    revision: 1,
    version: 1,
    content: null,
    anomalyReasons: [],
    modelName: "mock-llm-1",
    ...partial,
  };
}

/** 시연용 시작 자료. 이상 소견·AI 생성 실패·입력이 바뀜·테스트·사건 보고서·이미 승인된 건을 한 번씩 담았습니다. */
export function initialReports(): MockReport[] {
  const normalContent = dailyContent("홍○○", "2026-12-09");
  const anomalyContent = dailyContent("김○○", "2026-12-09", { summary: "복약을 놓치셔서 확인이 필요합니다." });
  anomalyContent.overallStatus = { ...anomalyContent.overallStatus, medication: "MISSED" };
  const busy = busyDayIncidents("2026-12-09");
  anomalyContent.incidents = busy.incidents;
  anomalyContent.anomalies = [
    ...busy.anomalies,
    { code: "MEDICATION_MISSED", at: "2026-12-09T10:20:00+09:00", refType: "VISIT_LOG", refId: "70000000-0000-4000-8000-000000000001", text: "오늘 복약을 하지 않았습니다." },
  ];
  return [
    report(1, { recipient: RECIPIENT.hong, createdAt: "2026-12-10T00:10:00+09:00", content: normalContent, isInputChanged: true }),
    report(2, {
      recipient: RECIPIENT.kim,
      createdAt: "2026-12-10T00:09:00+09:00",
      hasAnomaly: true,
      content: anomalyContent,
      anomalyReasons: [...busy.anomalies.map((a) => ({ code: a.code, text: a.text })), { code: "MEDICATION_MISSED", text: "복약을 놓쳤습니다." }],
    }),
    report(3, {
      recipient: RECIPIENT.lee,
      createdAt: "2026-12-10T00:11:00+09:00",
      hasAnomaly: true,
      isAiGenerationFailed: true,
      content: dailyContent("이○○", "2026-12-09", { failed: true }),
      anomalyReasons: [{ code: "AI_GENERATION_FAILED", text: "AI 문장을 만들지 못했습니다. 수치와 표만 채워졌습니다." }],
      modelName: null,
    }),
    report(4, { recipient: RECIPIENT.hong, reportDate: "2026-12-08", createdAt: "2026-12-09T00:10:00+09:00", content: dailyContent("홍○○", "2026-12-08"), isTest: true }),
    report(5, {
      type: "INCIDENT",
      reportDate: null,
      incidentId: "80000000-0000-4000-8000-000000000001",
      recipient: RECIPIENT.kim,
      createdAt: "2026-12-09T15:30:00+09:00",
      content: null,
    }),
  ];
}

export interface ReportMockDeps {
  authenticate(req: Request): { account: { me: { id: string; role: Role } } } | Response;
  json(status: number, body: unknown): Response;
  traceId(): string;
  fail(code: ErrorCode, details?: unknown): Response;
  now(): Date;
}

/** 목록 줄에는 본문·판 번호·사유·모델 이름을 싣지 않습니다. */
const toItem = (r: MockReport): ReportListItem => ({
  id: r.id,
  type: r.type,
  status: r.status,
  reportDate: r.reportDate,
  incidentId: r.incidentId,
  recipient: r.recipient,
  isTest: r.isTest,
  hasAnomaly: r.hasAnomaly,
  isAiGenerationFailed: r.isAiGenerationFailed,
  isInputChanged: r.isInputChanged,
  createdAt: r.createdAt,
  approvedAt: r.approvedAt,
});

export function createReportMock(deps: ReportMockDeps) {
  const reports = new Map(initialReports().map((r) => [r.id, r] as const));
  /** 서버가 받은 승인 요청 */
  const approvals: string[] = [];
  const ok = (data: unknown, meta: Record<string, unknown> = {}) => deps.json(200, { data, meta: { ...meta, traceId: deps.traceId() } });

  /** 이상 소견이 위, 그다음 만든 시각 최신순. 키가 곧 커서입니다. */
  const keyOf = (r: MockReport) => `${r.hasAnomaly ? 0 : 1}:${String(9_999_999_999_999 - Date.parse(r.createdAt)).padStart(13, "0")}:${r.id}`;

  function list(req: Request, url: URL): Response {
    const auth = deps.authenticate(req);
    if (auth instanceof Response) return auth;
    if (auth.account.me.role !== "SOCIAL_WORKER") return deps.fail("AUTH_ROLE_FORBIDDEN");
    const params = url.searchParams;
    const limitText = params.get("limit");
    const limit = limitText === null ? 20 : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) return deps.fail("VALIDATION_FAILED", { fields: [{ field: "limit", reason: "INVALID" }] });
    let after: string | null = null;
    if (params.get("cursor")) {
      try {
        after = atob(params.get("cursor")!);
      } catch {
        return deps.fail("VALIDATION_FAILED", { fields: [{ field: "cursor", reason: "INVALID" }] });
      }
    }
    const status = params.get("status");
    const type = params.get("type");
    const recipientId = params.get("recipientId");
    const isTest = params.get("isTest");
    const ordered = [...reports.values()]
      .filter((r) => (!status || r.status === status) && (!type || r.type === type) && (!recipientId || r.recipient.id === recipientId) && (isTest === null || String(r.isTest) === isTest))
      .map((r) => ({ r, key: keyOf(r) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const rest = after === null ? ordered : ordered.filter((e) => e.key > after);
    const page = rest.slice(0, limit);
    const nextCursor = rest.length > limit ? btoa(page[page.length - 1]!.key) : null;
    return ok(page.map((e) => toItem(e.r)), { nextCursor });
  }

  function detail(req: Request, id: string): Response {
    const auth = deps.authenticate(req);
    if (auth instanceof Response) return auth;
    if (auth.account.me.role !== "SOCIAL_WORKER" && auth.account.me.role !== "CARE_WORKER") return deps.fail("AUTH_ROLE_FORBIDDEN");
    const found = reports.get(id);
    return found ? ok(found) : deps.fail("RESOURCE_NOT_FOUND");
  }

  function approve(req: Request, id: string): Response {
    const auth = deps.authenticate(req);
    if (auth instanceof Response) return auth;
    if (auth.account.me.role !== "SOCIAL_WORKER") return deps.fail("AUTH_ROLE_FORBIDDEN");
    const found = reports.get(id);
    if (!found) return deps.fail("RESOURCE_NOT_FOUND");
    approvals.push(id);
    if (found.status !== "PENDING_REVIEW") return deps.fail("REPORT_STATUS_CONFLICT");
    // 사건 보고서는 결과 분류가 없으면 승인되지 않습니다(명세 F-RPT-05). 이번 범위에는 채우는 길이 없습니다.
    if (found.type === "INCIDENT") return deps.fail("REPORT_OUTCOME_REQUIRED");
    const approvedAt = deps.now().toISOString();
    reports.set(id, { ...found, status: "APPROVED", approvedAt, version: found.version + 1 });
    return ok({ id, status: "APPROVED", approvedAt, approvedBy: auth.account.me.id });
  }

  return { list, detail, approve, approvals };
}

export type ReportMock = ReturnType<typeof createReportMock>;

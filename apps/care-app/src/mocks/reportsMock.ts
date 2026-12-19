// 보고서 목록·상세·승인 mock (이슈 #142 중간발표 범위). 서버(#141)가 할 일을 흉내 냅니다.
// 응답 모양은 `@ai-care/contracts`의 `ReportListItem`·`ReportDetail`·`ReportApprovalResponse`를 그대로 따릅니다.
// - `GET /reports`: 사회복지사만. 이상 소견 건이 위, 그 안에서는 만든 시각이 최신인 것부터. 커서 방식.
// - `GET /reports/{id}`: 사회복지사·생활지원사.
// - `POST /reports/{id}/approval`: 사회복지사만. `PENDING_REVIEW`가 아니면 409 `REPORT_STATUS_CONFLICT`,
//   결과 분류가 없는 사건 보고서는 409 `REPORT_OUTCOME_REQUIRED`(이번 범위에는 결과 분류를 채우는 길이 없어 사건 보고서는 승인되지 않습니다).
//   "입력이 바뀜"이 켜진 보고서는 개별·일괄 모두 409 `REPORT_INPUT_CHANGED`이고, "다시 생성"하면 꺼집니다(#972).
import { INCIDENT_HANDLING_LABEL, REPORT_INCIDENT_STATUS_LABEL } from "../features/reports/labels.js";
import type { ReportDeliveryItem, DailyReportContent, ErrorCode, IncidentHandling, IncidentOutcome, IncidentStatus, IncidentType, ReportDetail, ReportListItem, Role, IncidentReportContent } from "@ai-care/contracts";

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
    overallStatus: { activity: "NORMAL", health: "GOOD", meal: "CONFIRMED", mealCount: 3, medication: "TAKEN", emotion: "STABLE" },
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
    // 첫 사건만 사건 보고서가 있는 것으로 둡니다(시연 mock). 나머지는 사건 보고서 생성(#159) 전이라 `null`.
    reportId: i === 0 ? REPORT_ID(5) : null,
    detectedAt: `${date}T${time}:00+09:00`,
    status,
    handling,
  }));
  const anomalies: DailyReportContent["anomalies"] = rows.map(([time, type, status, handling], i) => ({
    code: "INCIDENT_TODAY",
    at: incidents[i]!.detectedAt!,
    refType: "INCIDENT",
    refId: incidents[i]!.incidentId,
    text: `${time} ${TYPE_TEXT[type]} · ${REPORT_INCIDENT_STATUS_LABEL[status]} · ${INCIDENT_HANDLING_LABEL[handling]}`,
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
    report(1, { recipient: RECIPIENT.hong, createdAt: "2026-12-10T00:10:00+09:00", content: normalContent }),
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
    report(4, { recipient: RECIPIENT.hong, reportDate: "2026-12-08", createdAt: "2026-12-09T00:10:00+09:00", content: dailyContent("홍○○", "2026-12-08"), isTest: true, isInputChanged: true }),
    report(5, {
      type: "INCIDENT",
      reportDate: null,
      incidentId: "80000000-0000-4000-8000-000000000001",
      recipient: RECIPIENT.kim,
      createdAt: "2026-12-09T15:30:00+09:00",
      content: incidentContent(),
    }),
    report(6, { recipient: RECIPIENT.lee, status: "DELIVERED", reportDate: "2026-12-07", createdAt: "2026-12-08T00:10:00+09:00", approvedAt: "2026-12-08T09:00:00+09:00", content: dailyContent("이○○", "2026-12-07") }),
    report(7, { recipient: RECIPIENT.hong, status: "GENERATING", reportDate: "2026-12-10", createdAt: "2026-12-10T00:12:00+09:00" }),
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

function guardianReports() {
  const recipient = { id: "00000000-0000-4000-8000-000000000101", name: "홍○○" };
  return [
    {
      id: "00000000-0000-4000-8000-0000000009a1",
      type: "DAILY" as const,
      date: "2026-12-15",
      recipient,
      isTest: true,
      isNew: true,
      copy: {
        date: "2026-12-15",
        recipientName: recipient.name,
        summaryLine: "건강하게 지내셨습니다.",
        overallStatus: { activity: "NORMAL", health: "GOOD", meal: "CONFIRMED", medication: "TAKEN", emotion: "STABLE" },
        activity: { postureMinutes: { standing: 120, sitting: 300, lying: 480, absent: 60 }, hourly: [{ hour: 9, activityIndex: 0.6 }] },
        visitLogs: [{ serviceName: "안전 확인", startTime: "10:00", endTime: "11:00" }],
        incidents: [],
        recommendations: ["물을 자주 드시게 해 주세요."],
        agency: { name: "시범 기관", phone: "02-000-0000" },
      },
    },
  ];
}

export function createReportMock(deps: ReportMockDeps) {
  const reports = new Map(initialReports().map((r) => [r.id, r] as const));
  /** 서버가 받은 승인 요청 */
  const approvals: string[] = [];
  const revisions = new Map<string, unknown[]>();
  /** 사건 보고서를 열어 본 전달본. 수정하면 지웁니다. */
  const previewed = new Map<string, Set<string>>();
  let nextRejection: ErrorCode | null = null;
  const ok = (data: unknown, meta: Record<string, unknown> = {}) => deps.json(200, { data, meta: { ...meta, traceId: deps.traceId() } });

  /** 이상 소견이 위, 그다음 만든 시각 최신순. 키가 곧 커서입니다. */
  const keyOf = (r: MockReport) => `${r.hasAnomaly ? 0 : 1}:${String(9_999_999_999_999 - Date.parse(r.createdAt)).padStart(13, "0")}:${r.id}`;

  /** 보호자(`TEST-G01`)에게 전달된 전달본. 열람하면 "새 글"이 사라집니다. */
  const guardianCopies = guardianReports();
  const guardianItem = ({ copy, ...rest }: (typeof guardianCopies)[number]) => ({
    id: rest.id,
    type: rest.type,
    date: rest.date,
    summaryLine: copy.summaryLine,
    recipient: rest.recipient,
    isTest: rest.isTest,
    isNew: rest.isNew,
  });

  function list(req: Request, url: URL): Response {
    const auth = deps.authenticate(req);
    if (auth instanceof Response) return auth;
    if (auth.account.me.role === "GUARDIAN") return ok(guardianCopies.map(guardianItem), { nextCursor: null });
    const params = url.searchParams;
    const supplement = params.get("supplement") === "true";
    if (auth.account.me.role !== "SOCIAL_WORKER" && !(supplement && auth.account.me.role === "CARE_WORKER")) return deps.fail("AUTH_ROLE_FORBIDDEN");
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
    const status = params.get("status")?.split(",");
    const date = params.get("date");
    const type = params.get("type");
    const recipientId = params.get("recipientId");
    const isTest = params.get("isTest");
    const ordered = [...reports.values()]
      .filter((r) => (supplement ? !!r.rejection : status ? status.includes(r.status) : r.status !== "GENERATING") && (!date || r.reportDate === date) && (!type || r.type === type) && (!recipientId || r.recipient.id === recipientId) && (isTest === null || String(r.isTest) === isTest))
      .map((r) => ({ r, key: keyOf(r) }))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const rest = after === null ? ordered : ordered.filter((e) => e.key > after);
    const page = rest.slice(0, limit);
    const nextCursor = rest.length > limit ? btoa(page[page.length - 1]!.key) : null;
    const generatingCount = [...reports.values()].filter((r) => r.status === "GENERATING").length;
    return ok(page.map((e) => ({ ...toItem(e.r), ...(supplement && e.r.rejection ? { rejection: { rejectedAt: e.r.rejection.rejectedAt, missingItemCount: e.r.rejection.missingItemCount } } : {}) })), { nextCursor, generatingCount });
  }

  function detail(req: Request, id: string): Response {
    const auth = deps.authenticate(req);
    if (auth instanceof Response) return auth;
    if (auth.account.me.role === "GUARDIAN") {
      const mine = guardianCopies.find((r) => r.id === id);
      if (!mine) return deps.fail("RESOURCE_NOT_FOUND");
      mine.isNew = false;
      return ok({ id: mine.id, type: mine.type, date: mine.date, isTest: mine.isTest, recipient: mine.recipient, copy: mine.copy });
    }
    if (auth.account.me.role !== "SOCIAL_WORKER" && auth.account.me.role !== "CARE_WORKER") return deps.fail("AUTH_ROLE_FORBIDDEN");
    const found = reports.get(id);
    return found ? ok(found) : deps.fail("RESOURCE_NOT_FOUND");
  }

  /** 사회복지사 확인까지 한 번에 */
  function forSocialWorker(req: Request, id: string): { userId: string; found: MockReport } | Response {
    const auth = deps.authenticate(req);
    if (auth instanceof Response) return auth;
    if (auth.account.me.role !== "SOCIAL_WORKER") return deps.fail("AUTH_ROLE_FORBIDDEN");
    const found = reports.get(id);
    return found ? { userId: auth.account.me.id, found } : deps.fail("RESOURCE_NOT_FOUND");
  }

  function approveOne(found: MockReport, isBulk: boolean): ErrorCode | string {
    approvals.push(found.id);
    if (nextRejection) {
      const code = nextRejection;
      nextRejection = null;
      return code;
    }
    if (found.status !== "PENDING_REVIEW" || (isBulk && found.type !== "DAILY")) return "REPORT_STATUS_CONFLICT";
    if (isBulk && found.hasAnomaly) return "REPORT_HAS_ANOMALY";
    if (found.isInputChanged) return "REPORT_INPUT_CHANGED";
    if (found.type === "INCIDENT" && (previewed.get(found.id)?.size ?? 0) < 2) return "REPORT_PREVIEW_REQUIRED";
    const approvedAt = deps.now().toISOString();
    reports.set(found.id, { ...found, status: "APPROVED", approvedAt, version: found.version + 1 });
    return approvedAt;
  }

  function approve(req: Request, id: string): Response {
    const target = forSocialWorker(req, id);
    if (target instanceof Response) return target;
    const result = approveOne(target.found, false);
    if (result.startsWith("REPORT_")) return deps.fail(result as ErrorCode);
    return ok({ id, status: "APPROVED", approvedAt: result, approvedBy: target.userId });
  }

  async function approveBulk(req: Request): Promise<Response> {
    const auth = deps.authenticate(req);
    if (auth instanceof Response) return auth;
    if (auth.account.me.role !== "SOCIAL_WORKER") return deps.fail("AUTH_ROLE_FORBIDDEN");
    const { reportIds } = (await req.json()) as { reportIds: string[] };
    const results = reportIds.map((reportId) => {
      const found = reports.get(reportId);
      const result = found ? approveOne(found, true) : "RESOURCE_NOT_FOUND";
      if (result.startsWith("RE") === false) return { reportId, status: "APPROVED" };
      const message =
        result === "REPORT_HAS_ANOMALY"
          ? "이상 소견이 있는 보고서는 한 건씩 확인해 주세요."
          : result === "REPORT_INPUT_CHANGED"
            ? "보고서를 만든 뒤 그날의 안부확인이 바뀌었습니다. 다시 생성한 뒤 승인해 주세요."
            : "지금 상태에서는 승인할 수 없습니다.";
      return { reportId, error: { code: result, message } };
    });
    return ok({ results });
  }

  /** 사건 보고서 보완 완료에서 받은 담당자 입력 칸(#178). 시험이 보낸 값을 확인할 때 씁니다. */
  const supplements = new Map<string, unknown>();

  /** 반려. 워커의 누락 항목 정리는 고정 값으로 바로 흉내 냅니다. 사건 보고서는 정리를 돌리지 않아 누락 항목이 없습니다(#178). */
  async function reject(req: Request, id: string): Promise<Response> {
    const target = forSocialWorker(req, id);
    if (target instanceof Response) return target;
    const { reason } = (await req.json()) as { reason?: string };
    if (!reason?.trim()) return deps.fail("REJECTION_REASON_REQUIRED");
    if (target.found.status !== "PENDING_REVIEW") return deps.fail("REPORT_STATUS_CONFLICT");
    const rejectedAt = deps.now().toISOString();
    const isIncident = target.found.type === "INCIDENT";
    reports.set(id, {
      ...target.found,
      status: "REJECTED",
      version: target.found.version + 1,
      rejection: isIncident
        ? { reason, rejectedAt, rejectedByName: "박○○", missingItemCount: null, missingItems: null }
        : { reason, rejectedAt, rejectedByName: "박○○", missingItemCount: 1, missingItems: [{ field: "endTime", description: "종료 시각을 적어 주세요." }] },
    });
    return ok({ id, status: "REJECTED", rejectedAt });
  }

  async function regenerate(req: Request, id: string): Promise<Response> {
    const auth = deps.authenticate(req);
    if (auth instanceof Response) return auth;
    const found = reports.get(id);
    if (!found) return deps.fail("RESOURCE_NOT_FOUND");
    // 검토 대기의 "다시 생성"(F-RPT-10)은 사회복지사만, 반려된 보고서의 보완 완료(F-RPT-06)는 생활지원사·사회복지사가 합니다.
    if (found.status === "PENDING_REVIEW" && auth.account.me.role !== "SOCIAL_WORKER") return deps.fail("AUTH_ROLE_FORBIDDEN");
    if (found.status !== "REJECTED" && found.status !== "PENDING_REVIEW") return deps.fail("REPORT_STATUS_CONFLICT");
    // 사건 보고서 보완 완료의 입력 칸(#178). 조치한 담당자인지는 서버가 정하고 mock은 보지 않습니다.
    const body = (await req.json().catch(() => null)) as { supplement?: unknown } | null;
    if (body?.supplement !== undefined) {
      if (found.type !== "INCIDENT" || found.status !== "REJECTED") return deps.fail("VALIDATION_FAILED");
      supplements.set(id, body.supplement);
    }
    reports.set(id, { ...found, status: "GENERATING", revision: found.revision + 1, version: found.version + 1, content: null, isInputChanged: false });
    return ok({ id, status: "GENERATING", revision: found.revision + 1 });
  }

  async function edit(req: Request, id: string): Promise<Response> {
    const target = forSocialWorker(req, id);
    if (target instanceof Response) return target;
    const { found, userId } = target;
    const body = (await req.json()) as { version: number; changes: Array<{ path: string; text: string }> };
    if (found.status !== "PENDING_REVIEW") return deps.fail("REPORT_STATUS_CONFLICT");
    if (found.version !== body.version) return deps.fail("REPORT_VERSION_CONFLICT");
    const content = structuredClone(found.content) as unknown as Record<string, unknown>;
    const edits = body.changes.map(({ path, text }) => {
      const keys = path.split(".");
      const last = keys.pop()!;
      let node = content;
      for (const key of keys) {
        if (node[key] === null) node[key] = { text: "", source: "INPUT" };
        node = node[key] as Record<string, unknown>;
      }
      const before = typeof node[last] === "string" ? (node[last] as string) : null;
      node[last] = text;
      return { path, before, after: text };
    });
    const next = { ...found, content: content as unknown as MockReport["content"], version: found.version + 1 };
    reports.set(id, next);
    previewed.delete(id);
    revisions.set(id, [
      { id: REPORT_ID(900 + next.version), revision: next.revision, reason: "EDITED", edits, createdBy: { id: userId, name: "박○○" }, createdAt: deps.now().toISOString() },
      ...(revisions.get(id) ?? []),
    ]);
    return ok(next);
  }

  function listRevisions(req: Request, id: string): Response {
    const target = forSocialWorker(req, id);
    return target instanceof Response ? target : ok({ items: revisions.get(id) ?? [] });
  }

  function preview(req: Request, id: string, url: URL): Response {
    const target = forSocialWorker(req, id);
    if (target instanceof Response) return target;
    const { found } = target;
    const audience = url.searchParams.get("audience") === "GUARDIAN" ? "GUARDIAN" : "AGENCY";
    if (found.content === null) return deps.fail("REPORT_STATUS_CONFLICT");
    previewed.set(id, (previewed.get(id) ?? new Set()).add(audience));
    return ok({
      audience,
      type: found.type,
      copy: previewCopy(found, audience),
      omitted: audience === "GUARDIAN" ? ["이상 징후", "안부확인 업무내용(생활지원사 메모)"] : [],
      recipients: { agencyEmail: "agency@example.test", guardianCount: found.recipient.id === RECIPIENT.lee.id ? 0 : 2 },
    });
  }

  /** 사건 보고서가 가리키는 사건을 바꿉니다(mock 사건과 잇는 데 씀). */
  function linkIncident(reportId: string, incidentId: string) {
    reports.set(reportId, { ...reports.get(reportId)!, incidentId });
  }

  /** 다음 승인 한 번을 이 오류 코드(`REPORT_…`)로 거절합니다. */
  function rejectNextApproval(code: ErrorCode) {
    nextRejection = code;
  }

  /** 다른 사람이 먼저 고친 것처럼 버전만 올립니다. */
  function bumpVersion(reportId: string) {
    const found = reports.get(reportId)!;
    reports.set(reportId, { ...found, version: found.version + 1 });
  }

  /** 전달 현황. 정해 두지 않은 보고서는 빈 목록입니다. */
  const deliveries = new Map<string, ReportDeliveryItem[]>();
  function setDeliveries(reportId: string, status: MockReport["status"], items: ReportDeliveryItem[]) {
    reports.set(reportId, { ...reports.get(reportId)!, status });
    deliveries.set(reportId, items);
  }

  function listDeliveries(req: Request, id: string): Response {
    const target = forSocialWorker(req, id);
    return target instanceof Response ? target : ok({ status: target.found.status, items: deliveries.get(id) ?? [] });
  }

  /** 횟수가 남은 실패 건을 `PENDING`으로 되돌립니다. */
  function resend(req: Request, id: string): Response {
    const target = forSocialWorker(req, id);
    if (target instanceof Response) return target;
    const items = deliveries.get(id) ?? [];
    const can = (i: ReportDeliveryItem) => i.status === "DELIVERY_FAILED" && i.resendRemaining > 0;
    const resendCount = items.filter(can).length;
    if (target.found.status !== "DELIVERY_FAILED" || resendCount === 0) return deps.fail("REPORT_STATUS_CONFLICT");
    deliveries.set(id, items.map((i) => (can(i) ? { ...i, status: "PENDING", failureReason: null, resendRemaining: i.resendRemaining - 1 } : i)));
    return ok({ status: target.found.status, resendCount });
  }

  return { supplements, reject, regenerate, setDeliveries, listDeliveries, resend, bumpVersion, rejectNextApproval, list, detail, approve, approveBulk, edit, listRevisions, preview, approvals, linkIncident };
}

export type ReportMock = ReturnType<typeof createReportMock>;

const AGENCY = { name: "가상복지센터", phone: "02-000-0000" };

/** 서버의 전달본 규칙(`toAgency…`·`toGuardian…`)을 줄여 흉내 냅니다. */
function previewCopy(r: MockReport, audience: "AGENCY" | "GUARDIAN"): Record<string, unknown> {
  if (r.type === "INCIDENT") {
    const content = r.content as IncidentReportContent;
    const { guardian, ...rest } = content;
    if (audience === "AGENCY") return rest;
    return {
      summaryLine: (guardian as { summaryLine?: string }).summaryLine ?? "",
      agency: AGENCY,
      recipientName: r.recipient.name,
      detectedAt: content.accident.occurredAt,
      place: content.accident.place,
      handling: "ON_SITE",
      planSummary: (guardian as { planSummary?: string }).planSummary ?? null,
    };
  }
  const content = r.content as DailyReportContent;
  if (audience === "AGENCY") {
    return { ...content, guardian: undefined, review: null };
  }
  return {
    date: r.reportDate,
    recipientName: r.recipient.name,
    summaryLine: content.guardian.summaryLine || "오늘도 잘 지내셨습니다.",
    overallStatus: content.overallStatus,
    activity: content.activity,
    visitLogs: content.visitLogs.map((v) => ({ serviceName: v.serviceName, startTime: v.startTime, endTime: v.endTime })),
    incidents: content.incidents.map((i) => ({ type: i.type, detectedAt: i.detectedAt ?? null, handling: i.handling ?? null })),
    recommendations: content.guardian.recommendations,
    agency: AGENCY,
  };
}

/** 사건 보고서 본문(F-RPT-03 구성 0~7). 안쪽 키는 명세에 없는 것이 많아 문장 하나씩만 둡니다. */
function incidentContent(): IncidentReportContent {
  return {
    summary: { text: "12월 9일 거실에서 낙상이 의심되어 담당자가 확인했습니다." },
    agency: { name: AGENCY.name },
    recipient: { name: "김○○" },
    environment: { text: "독거, 거실과 침실에 카메라" },
    accident: {
      accidentTypes: ["낙상 의심"],
      place: "거실",
      occurredAt: "2026-12-09T15:20:00+09:00",
      cause: null,
      foundAt: "2026-12-09T15:20:00+09:00",
      foundBy: "시스템 자동 감지",
      timeline: [],
      actions: [],
      plan: { text: "며칠 동안 걸음을 살핍니다.", source: "AI" },
      hospital: null,
      guardianContactResult: null,
    },
    evidence: { text: "감지 점수 87" },
    judgement: {},
    result: {},
    guardian: { summaryLine: "거실에서 낙상이 의심되어 확인했습니다.", planSummary: "며칠 더 살펴봅니다." },
  };
}

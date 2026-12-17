// 보고서·안부확인 조회(`AD-063`, 이슈 #155) 시험의 가짜 경로. `testing/fakeServer.ts`는 고치지 않고 `FakeServer.on`으로 등록합니다.
// 서버 규칙 가운데 화면이 기대는 것만 흉내 냅니다: 관리자 응답에는 민감 항목이 없음(#141·#139), 펼치기는 사유가 공백뿐이면 400이고
// 부를 때마다 사유와 함께 감사 기록 한 줄(`state.audits`)을 남김(#154).
import type { AdminReportDetail, ReportListItem, ReportSensitiveView, VisitLogAdminDetail, VisitLogListItem, VisitLogSensitiveView } from "@ai-care/contracts";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { App } from "../../App";
import { createServices } from "../../services";
import { SessionProvider } from "../../session/SessionProvider";
import { error, FakeServer, json, type FakeRequest } from "../fakeServer";

export const REPORT_ID = "00000000-0000-4000-8000-000000063001";
export const VISIT_LOG_ID = "00000000-0000-4000-8000-000000063101";
const RECIPIENT_ID = "00000000-0000-4000-8000-000000063201";

/** 펼치기 전에는 화면에 나오면 안 되는 값 */
export const SECRET_MEMO = "가상 메모: 무릎 통증 호소";
export const SECRET_EVIDENCE = "가상 감지 근거: 거실 카메라 14:02 낙상 자세";

export const reportItem: ReportListItem = {
  id: REPORT_ID,
  type: "DAILY",
  status: "DELIVERED",
  reportDate: "2026-12-08",
  incidentId: null,
  recipient: { id: RECIPIENT_ID, name: "가상대상자01" },
  isTest: false,
  hasAnomaly: true,
  isAiGenerationFailed: false,
  isInputChanged: false,
  createdAt: "2026-12-08T15:00:00Z",
  approvedAt: "2026-12-08T16:00:00Z",
};

const reportDetail: AdminReportDetail = {
  ...reportItem,
  revision: 1,
  version: 1,
  modelName: null,
  anomalyCodes: ["HEALTH_ABNORMAL"],
  content: {
    overallStatus: { activity: "보통", meal: "CONFIRMED", mealCount: 2 },
    activity: {
      postureMinutes: { standing: 120, sitting: 300, lying: 480, absent: 60 },
      byCamera: [{ label: "거실", activeMinutes: 200, uptimePct: 95, detectableMinutes: 1300 }],
      hourly: [{ hour: 9, activityIndex: 3 }],
    },
    visitLogs: [{ serviceName: "방문", startTime: "10:00", endTime: "10:30", durationMin: 30 }],
    anomalies: [{ code: "HEALTH_ABNORMAL", at: "2026-12-08T05:02:00Z" }],
    incidents: [{ incidentId: "00000000-0000-4000-8000-000000063501", displayNo: "INC-20261208-0001", type: "FALL", outcome: "FALSE_ALARM", reportId: null }],
  },
};

export const INCIDENT_REPORT_ID = "00000000-0000-4000-8000-000000063002";

export const incidentReportItem: ReportListItem = {
  ...reportItem,
  id: INCIDENT_REPORT_ID,
  type: "INCIDENT",
  status: "PENDING_REVIEW",
  reportDate: null,
  incidentId: "00000000-0000-4000-8000-000000063501",
  hasAnomaly: false,
  approvedAt: null,
};

const incidentReportDetail: AdminReportDetail = {
  ...incidentReportItem,
  revision: 1,
  version: 1,
  modelName: null,
  anomalyCodes: [],
  content: { accident: { accidentTypes: ["낙상"], place: "거실", occurredAt: "2026-12-08T05:02:00Z", foundAt: "2026-12-08T05:03:00Z" } },
};

/** 화면에 그대로 나오면 안 되는 본문 칸 이름(영문)과 코드 값 */
export const RAW_CONTENT_KEYS = [
  "overallStatus", "postureMinutes", "byCamera", "activeMinutes", "uptimePct", "detectableMinutes", "hourly", "activityIndex",
  "serviceName", "durationMin", "displayNo", "outcome", "accidentTypes", "place", "occurredAt", "foundAt", "incidentId",
  "FALL", "FALSE_ALARM", "CONFIRMED", "2026-12-08T05:02:00Z",
];

const reportSensitive: ReportSensitiveView = {
  reportId: REPORT_ID,
  type: "DAILY",
  revision: 1,
  isMasked: false,
  sections: {
    summaryLine: { text: "가상 요약: 대체로 평온한 하루", source: "AI" },
    overallStatus: { activity: "보통", health: "ABNORMAL", meal: "CONFIRMED", mealCount: 2, medication: "TAKEN", emotion: "NO_RECORD" },
    visitLogs: [],
    anomalies: [{ code: "HEALTH_ABNORMAL", at: null, refType: null, refId: null, text: SECRET_EVIDENCE }],
    recommendations: [],
  },
};

export const visitLogItem: VisitLogListItem = {
  kind: "RECORD",
  visitLogId: VISIT_LOG_ID,
  recipient: { id: RECIPIENT_ID, name: "가상대상자01" },
  status: "CONFIRMED",
  source: "FORM",
  documentId: null,
  visitDate: "2026-12-08",
  startTime: "10:00",
  endTime: "10:30",
  serviceType: "VISIT",
  summary: { health: "CAUTION", mealStatus: "CONFIRMED", medication: "TAKEN", emotion: "STABLE" },
  isMine: false,
  confirmedAt: "2026-12-08T01:30:00Z",
  createdAt: "2026-12-08T01:30:00Z",
};

const visitLogDetail: VisitLogAdminDetail = {
  visitLogId: VISIT_LOG_ID,
  recipientId: RECIPIENT_ID,
  careWorkerId: "00000000-0000-4000-8000-000000063301",
  status: "CONFIRMED",
  source: "FORM",
  documentId: null,
  schemaVersion: "0.2-draft",
  fields: {
    visitDate: "2026-12-08",
    startTime: "10:00",
    endTime: "10:30",
    serviceType: "VISIT",
    health: "CAUTION",
    mealStatus: "CONFIRMED",
    mealCount: 2,
    medication: "TAKEN",
    emotion: "STABLE",
    specialNote: "PRESENT",
    fallRiskEnv: "OK",
    fireHeating: "OK",
    cameraStatus: "OK",
    callResult: null,
    missedCallCount: null,
    voiceAbnormality: null,
    addressConfirmed: true,
  } as VisitLogAdminDetail["fields"],
  confirmedAt: "2026-12-08T01:30:00Z",
  supersededById: null,
  createdAt: "2026-12-08T01:30:00Z",
  updatedAt: "2026-12-08T01:30:00Z",
  isMasked: true,
};

const visitLogSensitive: VisitLogSensitiveView = {
  visitLogId: VISIT_LOG_ID,
  recipientId: RECIPIENT_ID,
  isMasked: false,
  fields: { memo: SECRET_MEMO, temperatureC: 36.8, systolicBp: 130, diastolicBp: 85 },
};

export interface ReportAudit {
  target: "REPORT" | "VISIT_LOG";
  id: string;
  reason: string;
}

function reasonOf(request: FakeRequest): string | null {
  const body = request.body as { reason?: unknown } | null;
  return typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim() : null;
}

/** 관리자로 로그인된 브라우저에서 `path`를 열고 `AD-063`의 가짜 경로를 등록합니다. */
export function openReports(path = "/reports") {
  const server = new FakeServer();
  server.signInFromOtherApp("TEST-A01");
  const state = { audits: [] as ReportAudit[] };
  const page = (data: unknown[]) => json(200, { data, meta: { traceId: "t", nextCursor: null } });
  server
    .on("GET", "/reports", () => page([reportItem, incidentReportItem]))
    .on("GET", `/reports/${INCIDENT_REPORT_ID}`, () => json(200, { data: incidentReportDetail, meta: { traceId: "t" } }))
    .on("GET", `/reports/${REPORT_ID}`, () => json(200, { data: reportDetail, meta: { traceId: "t" } }))
    .on("POST", `/reports/${REPORT_ID}/sensitive-views`, (request) => {
      const reason = reasonOf(request);
      if (!reason) return error(400, "VALIDATION_FAILED", "사유를 입력해 주세요.");
      state.audits.push({ target: "REPORT", id: REPORT_ID, reason });
      return json(200, { data: reportSensitive, meta: { traceId: "t" } });
    })
    .on("GET", "/visit-logs", () => page([visitLogItem, { kind: "DOCUMENT", documentId: "00000000-0000-4000-8000-000000063401", recipient: { id: RECIPIENT_ID, name: "가상대상자02" }, status: "FAILED", failReason: "글자를 읽지 못했습니다.", createdAt: "2026-12-08T02:00:00Z" }]))
    .on("GET", `/visit-logs/${VISIT_LOG_ID}`, () => json(200, { data: visitLogDetail, meta: { traceId: "t" } }))
    .on("POST", `/visit-logs/${VISIT_LOG_ID}/sensitive-views`, (request) => {
      const reason = reasonOf(request);
      if (!reason) return error(400, "VALIDATION_FAILED", "사유를 입력해 주세요.");
      state.audits.push({ target: "VISIT_LOG", id: VISIT_LOG_ID, reason });
      return json(200, { data: visitLogSensitive, meta: { traceId: "t" } });
    });
  render(
    <MemoryRouter initialEntries={[path]}>
      <SessionProvider services={createServices(server.fetch, "/api/v1")}>
        <App />
      </SessionProvider>
    </MemoryRouter>,
  );
  return { server, state };
}

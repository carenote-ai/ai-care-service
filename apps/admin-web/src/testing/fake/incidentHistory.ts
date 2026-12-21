// 사건 모니터·모의 119·발송 실패 화면(`AD-060`~`AD-062`, 이슈 #137) 시험의 가짜 경로. `testing/fakeServer.ts`는 고치지 않고 `FakeServer.on`으로 등록합니다.
// 서버 규칙 가운데 화면이 기대는 것만 흉내 냅니다: 관리자가 아니면 403, 목록에는 상세 주소·전화번호가 없음,
// 신고 내용(주소)은 `GET /emergency-calls/{id}`에만 있고 부를 때마다 감사 기록 한 줄(`state.audits`), 필터 쿼리는 서버가 거름.
import type { EmergencyCallDetail, EmergencyCallListItem, EmergencyCallReport, FailedNotificationListItem, IncidentListItem, TimelineEntry } from "@ai-care/contracts";
import { json, type FakeServer } from "../fakeServer";

const uuid = (group: string, n: number) => `00000000-0000-4000-8000-0000${group}${String(n).padStart(4, "0")}`;
export const incidentId = (n: number) => uuid("0060", n);
export const callId = (n: number) => uuid("0061", n);
export const notificationId = (n: number) => uuid("0062", n);

/** 화면에 나오면 안 되는 값. 목록 응답에는 싣지 않고 신고 내용에만 있습니다. */
export const SECRET_ADDRESS = "가상로 12 가상아파트 101동 202호";

export function incident(n: number, overrides: Partial<IncidentListItem> = {}): IncidentListItem {
  return {
    id: incidentId(n),
    displayNo: `INC-20261208-${String(n).padStart(4, "0")}`,
    type: "FALL",
    status: "NOTIFYING_1ST",
    isTest: false,
    detectedAt: "2026-12-08T05:32:41Z",
    recipient: { id: uuid("00c0", n), name: `가상대상자${String(n).padStart(2, "0")}` },
    cameras: [],
    chain: { step: 1, timer: "READ", dueAt: "2026-12-08T05:33:41Z" },
    action: null,
    outcome: null,
    emergencyCall: null,
    closeMethod: null,
    myPermissions: { view: "RECORD", contactViewUntil: null },
    ...overrides,
  };
}

export function call(n: number, overrides: Partial<EmergencyCallListItem> = {}): EmergencyCallListItem {
  return {
    id: callId(n),
    createdAt: `2026-12-08T05:3${n}:41Z`,
    incident: { id: incidentId(n), displayNo: `INC-20261208-${String(n).padStart(4, "0")}`, type: "FALL", status: "ESCALATED_119", isTest: false, detectedAt: "2026-12-08T05:32:41Z" },
    recipient: { id: uuid("00c0", n), name: `가상대상자${String(n).padStart(2, "0")}` },
    trigger: "NO_RESPONSE",
    result: "ACCEPTED",
    failReason: null,
    sentAt: `2026-12-08T05:3${n}:42Z`,
    acceptedAt: `2026-12-08T05:3${n}:43Z`,
    acceptNo: `MOCK-${n}`,
    retryCount: 0,
    recoveryNotifiedAt: null,
    ...overrides,
  };
}

export const REPORT: EmergencyCallReport = {
  name: "가상대상자01",
  address: { region: "서울 가상구", detail: SECRET_ADDRESS },
  age: 81,
  gender: "여",
  detectedAt: "2026-12-08T05:32:41Z",
  situation: "낙상 감지 뒤 담당자 무응답",
};

export function failure(n: number, overrides: Partial<FailedNotificationListItem> = {}): FailedNotificationListItem {
  return {
    id: notificationId(n),
    failedAt: `2026-12-08T05:4${n}:05Z`,
    type: "INCIDENT_STEP",
    channel: "EMERGENCY",
    incident: { id: incidentId(n), displayNo: `INC-20261208-${String(n).padStart(4, "0")}`, isTest: false },
    step: 1,
    receiver: { id: uuid("00e0", n), name: `가상담당자${String(n).padStart(2, "0")}`, role: "CARE_WORKER" },
    failReason: "FCM_UNREGISTERED",
    retryCount: 3,
    dlqResult: "ADVANCED",
    ...overrides,
  };
}

export interface HistoryFakeOptions {
  incidents?: IncidentListItem[];
  timelines?: Record<string, TimelineEntry[]>;
  calls?: EmergencyCallListItem[];
  /** 접수 ID별 신고 내용. 없으면 `REPORT`. `null`이면 읽지 못한 것(`isReportUnavailable`) */
  reports?: Record<string, EmergencyCallReport | null>;
  failures?: FailedNotificationListItem[];
  pageSize?: number;
  /** 사건 ID별로, 그 타임라인의 n번째(1부터) 요청부터는 이 약속이 풀릴 때까지 붙잡아 둡니다. 응답 순서 경쟁 시험용 */
  holdTimeline?: Record<string, { from: number; until: Promise<void> }>;
}

function fail(status: number, code: string, message: string) {
  return json(status, { error: { code, message, details: null, traceId: "00000000-0000-4000-8000-000000000000" } });
}

/** 가짜 경로를 등록하고, 시험이 들여다보거나 바꿀 상태를 돌려줍니다. `state.calls`에 줄을 더하면 다음 조회부터 나옵니다. */
export function installHistoryFakes(server: FakeServer, options: HistoryFakeOptions = {}) {
  const state = {
    incidents: options.incidents ?? [incident(1)],
    calls: options.calls ?? [call(1)],
    failures: options.failures ?? [failure(1)],
    /** 신고 내용을 조회한 접수 ID(서버의 감사 로그 흉내) */
    audits: [] as string[],
  };
  const pageSize = options.pageSize ?? 20;

  function paged<T extends { id: string }>(rows: T[], cursor: string | null) {
    const start = cursor ? rows.findIndex((row) => row.id === cursor) + 1 : 0;
    const page = rows.slice(start, start + pageSize);
    const last = page[page.length - 1];
    return json(200, { data: page, meta: { traceId: "t", nextCursor: rows.length > start + pageSize && last ? last.id : null } });
  }

  server.on("GET", "/incidents", ({ account, url }) => {
    if (account.role !== "ADMIN") return fail(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다.");
    const q = url.searchParams;
    const rows = state.incidents.filter(
      (row) =>
        (!q.get("status") || row.status === q.get("status")) &&
        (!q.get("type") || row.type === q.get("type")) &&
        (!q.get("nextPhase") || row.chain.timer === q.get("nextPhase")) &&
        (q.get("isTest") !== "false" || !row.isTest),
    );
    return paged(rows, q.get("cursor"));
  });

  for (const [id, rows] of Object.entries(options.timelines ?? {})) {
    let calls = 0;
    server.on("GET", `/incidents/${id}/timeline`, async () => {
      calls += 1;
      const hold = options.holdTimeline?.[id];
      if (hold && calls >= hold.from) await hold.until;
      return json(200, { data: rows, meta: { traceId: "t" } });
    });
  }

  server.on("GET", "/emergency-calls", ({ account, url }) => {
    if (account.role !== "ADMIN") return fail(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다.");
    const only = url.searchParams.get("incidentId");
    const rows = [...state.calls].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)).filter((row) => !only || row.incident.id === only);
    return paged(rows, url.searchParams.get("cursor"));
  });

  for (const row of [...state.calls, call(8), call(9)]) {
    server.on("GET", `/emergency-calls/${row.id}`, ({ account }) => {
      if (account.role !== "ADMIN") return fail(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다.");
      const found = state.calls.find((c) => c.id === row.id);
      if (!found) return fail(404, "NOT_FOUND", "없는 접수 기록입니다.");
      const report = options.reports && row.id in options.reports ? options.reports[row.id]! : REPORT;
      if (report) state.audits.push(row.id);
      const data: EmergencyCallDetail = { ...found, report, isReportUnavailable: report === null };
      return json(200, { data, meta: { traceId: "t" } });
    });
  }

  server.on("GET", "/notifications", ({ account, url }) => {
    if (account.role !== "ADMIN") return fail(403, "AUTH_ROLE_FORBIDDEN", "권한이 없습니다.");
    if (url.searchParams.get("status") !== "FAILED") return fail(400, "VALIDATION_FAILED", "입력값을 확인해 주세요.");
    return paged(state.failures, url.searchParams.get("cursor"));
  });

  return state;
}

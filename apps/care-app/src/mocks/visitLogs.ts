// 안부확인 API mock (이슈 #138, 서버는 #114). 응답 형식과 검증은 서버와 같은 contracts 정의·함수(`VisitLogCreateRequest`, `findVisitLogProblems`)를 씁니다.
// 시연용 기록 셋을 미리 둡니다(가린 이름의 mock 대상자만):
// - `todayVisit`: 홍○○ 오늘 방문, TEST-S01 작성 → 같은 날 다시 저장하면 중복(`CW-021`)
// - `crisisPhone`: 김○○ 어제 전화, TEST-S02 작성, 정서 "위기 언급"·음성 "발음 어눌" → TEST-S01에게는 수정·취소 버튼 없음
// - `missedApproved`: 이○○ 어제 전화 미수신 3회, TEST-S01 작성, 그 날짜 일일 리포트 승인됨 → 작성자에게도 버튼 없음
import {
  VisitLogCreateRequest,
  VisitLogUpdateRequest,
  VISIT_LOG_SCHEMA_VERSION,
  applyVisitLogDefaults,
  buildVisitLogSchemaResponse,
  findVisitLogProblems,
  isVisitDateInRange,
  type ErrorCode,
  type Role,
  type VisitLogDetail,
  type VisitLogListDocument,
  type VisitLogListItem,
  type VisitLogSchemaResponse,
  type VisitLogStatus,
} from "@ai-care/contracts";
import { todayKst } from "../features/visitLog/form.js";

/** 시연 mock이 서버 설정 `visit_log.backdate_days`(기본값)를 흉내 내는 값. 실제 서버는 설정 파일 값을 정의 조회 응답으로 줍니다(#398). */
const MOCK_BACKDATE_DAYS = 7;

export interface MockVisitLogDeps {
  ok(data: unknown, status?: number): Response;
  okList(data: unknown[], nextCursor: string | null): Response;
  fail(code: ErrorCode, details?: unknown): Response;
  now(): Date;
  /** 로그인한 사람. 아니면 돌려줄 응답 */
  viewer(req: Request): Response | { viewerId: string; role: Role };
  /** 배정된 대상자 ID들 */
  assignedRecipientIds(): string[];
  /** 계정 로그인 ID → 사용자 ID */
  userIdOf(loginId: string): string;
  /** 대상자 ID → 이름 */
  recipientNameOf(recipientId: string): string;
}

type Fields = VisitLogDetail["fields"];

export interface MockVisitLog {
  id: string;
  /** PDF에서 읽은 기록이면 그 문서. 없으면 `null`로 내줍니다. */
  documentId?: string;
  recipientId: string;
  careWorkerId: string;
  status: VisitLogStatus;
  source: "FORM" | "PDF";
  schemaVersion: string;
  fields: Fields;
  confirmedAt: string | null;
  supersededById: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MockVisitLogs {
  /** 서버가 가진 기록 전부(시험에서 저장 결과를 확인) */
  records: MockVisitLog[];
  /** 시연용 기록 ID */
  seeded: { todayVisit: string; crisisPhone: string; missedApproved: string };
  /** 목록에 더 얹을 문서 줄(읽는 중·추출 실패). 서버가 문서 줄을 주는 일은 #152이라 시험이 고정 자료를 넣습니다. */
  documentItems: VisitLogListDocument[];
  /** 기록을 하나 더합니다(확인 전·취소됨 같은 상태를 만들 때). */
  add(init: { recipientId: string; careWorkerId: string; status?: VisitLogStatus; source?: "FORM" | "PDF"; documentId?: string; fields: Partial<Fields> }): string;
  /** `GET /visit-log-schema` 응답을 바꿉니다(정의에 칸을 더한 경우 흉내). */
  setSchema(change: ((base: VisitLogSchemaResponse) => VisitLogSchemaResponse) | null): void;
}

const RECIPIENT = {
  first: "10000000-0000-4000-8000-000000000001",
  second: "10000000-0000-4000-8000-000000000002",
  third: "10000000-0000-4000-8000-000000000003",
} as const;

const EMPTY: Fields = {
  visitDate: null,
  startTime: null,
  endTime: null,
  serviceType: null,
  health: null,
  mealStatus: null,
  mealCount: null,
  medication: null,
  emotion: null,
  specialNote: null,
  memo: null,
  temperatureC: null,
  systolicBp: null,
  diastolicBp: null,
  fallRiskEnv: null,
  fireHeating: null,
  cameraStatus: null,
  callResult: null,
  missedCallCount: null,
  voiceAbnormality: null,
  addressConfirmed: null,
};

const STAFF: readonly Role[] = ["CARE_WORKER", "SOCIAL_WORKER"];
const EDITABLE: readonly VisitLogStatus[] = ["DRAFT", "CONFIRMED"];

function daysBefore(today: string, days: number): string {
  return new Date(Date.parse(`${today}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
}

export function createMockVisitLogs(deps: MockVisitLogDeps) {
  let seq = 0;
  const uuid = () => `40000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;
  const stamp = () => deps.now().toISOString();
  const today = todayKst(deps.now());
  const yesterday = daysBefore(today, 1);
  let schemaChange: ((base: VisitLogSchemaResponse) => VisitLogSchemaResponse) | null = null;
  /** 일일 리포트가 승인된 대상자·날짜 */
  const approvedDays = new Set<string>([`${RECIPIENT.third}|${yesterday}`]);

  const record = (init: Pick<MockVisitLog, "recipientId" | "careWorkerId"> & { fields: Partial<Fields> }): MockVisitLog => ({
    id: uuid(),
    recipientId: init.recipientId,
    careWorkerId: init.careWorkerId,
    status: "CONFIRMED",
    source: "FORM",
    schemaVersion: VISIT_LOG_SCHEMA_VERSION,
    fields: { ...EMPTY, ...init.fields },
    confirmedAt: stamp(),
    supersededById: null,
    createdAt: stamp(),
    updatedAt: stamp(),
  });

  const s01 = deps.userIdOf("TEST-S01");
  const s02 = deps.userIdOf("TEST-S02");
  const todayVisit = record({
    recipientId: RECIPIENT.first,
    careWorkerId: s01,
    fields: {
      visitDate: today,
      startTime: "09:30",
      endTime: "10:10",
      serviceType: "VISIT",
      health: "GOOD",
      mealStatus: "CONFIRMED",
      mealCount: 2,
      medication: "TAKEN",
      emotion: "STABLE",
      specialNote: "NONE",
      addressConfirmed: true,
      temperatureC: 36.5,
      systolicBp: 122,
      diastolicBp: 80,
      fallRiskEnv: "OK",
      fireHeating: "OK",
      cameraStatus: "OK",
      memo: "아침 식사와 약 복용을 확인함.",
    },
  });
  const crisisPhone = record({
    recipientId: RECIPIENT.second,
    careWorkerId: s02,
    fields: {
      visitDate: yesterday,
      startTime: "14:00",
      endTime: "14:12",
      serviceType: "PHONE",
      health: "CAUTION",
      mealStatus: "SKIPPED",
      mealCount: 0,
      medication: "MISSED",
      emotion: "CRISIS_MENTION",
      specialNote: "PRESENT",
      callResult: "ANSWERED",
      voiceAbnormality: "SLURRED",
      memo: "통화 중 힘들다는 말씀을 반복하심. 방문 전환 검토 필요.",
    },
  });
  const missedApproved = record({
    recipientId: RECIPIENT.third,
    careWorkerId: s01,
    fields: {
      visitDate: yesterday,
      startTime: "11:00",
      endTime: "11:05",
      serviceType: "PHONE",
      specialNote: "NONE",
      callResult: "MISSED",
      missedCallCount: 3,
    },
  });
  const logs = new Map<string, MockVisitLog>([todayVisit, crisisPhone, missedApproved].map((r) => [r.id, r]));
  const state: MockVisitLogs = {
    records: [...logs.values()],
    seeded: { todayVisit: todayVisit.id, crisisPhone: crisisPhone.id, missedApproved: missedApproved.id },
    documentItems: [],
    add(init) {
      const log = record({ recipientId: init.recipientId, careWorkerId: init.careWorkerId, fields: init.fields });
      log.status = init.status ?? "CONFIRMED";
      log.source = init.source ?? "FORM";
      log.documentId = init.documentId;
      if (log.status === "DRAFT") log.confirmedAt = null;
      insert(log);
      return log.id;
    },
    setSchema(change) {
      schemaChange = change;
    },
  };
  const insert = (log: MockVisitLog) => {
    logs.set(log.id, log);
    state.records.push(log);
  };

  const canEdit = (viewerId: string, log: MockVisitLog) =>
    log.careWorkerId === viewerId && EDITABLE.includes(log.status) && !approvedDays.has(`${log.recipientId}|${log.fields.visitDate}`);

  const detail = (viewerId: string, log: MockVisitLog): VisitLogDetail => ({
    visitLogId: log.id,
    recipientId: log.recipientId,
    careWorkerId: log.careWorkerId,
    status: log.status,
    source: log.source,
    documentId: log.documentId ?? null,
    schemaVersion: log.schemaVersion,
    fields: log.fields,
    confirmedAt: log.confirmedAt,
    supersededById: log.supersededById,
    createdAt: log.createdAt,
    updatedAt: log.updatedAt,
    myPermissions: { canEdit: canEdit(viewerId, log) },
  });

  const zodFail = (issues: ReadonlyArray<{ path: PropertyKey[]; code: string }>) =>
    deps.fail("VALIDATION_FAILED", { fields: issues.map((i) => ({ field: i.path.map(String).join("."), reason: i.code })) });

  async function bodyOf(req: Request): Promise<unknown> {
    try {
      return await req.json();
    } catch {
      return null;
    }
  }

  function staff(req: Request, roles: readonly Role[] = STAFF): Response | { viewerId: string; role: Role } {
    const who = deps.viewer(req);
    if (who instanceof Response) return who;
    return roles.includes(who.role) ? who : deps.fail("AUTH_ROLE_FORBIDDEN");
  }

  /** 서버의 `loadVisible`: 없으면 404, 배정되지 않았으면 403. */
  function visible(id: string): Response | MockVisitLog {
    const log = logs.get(id);
    if (!log) return deps.fail("RESOURCE_NOT_FOUND");
    if (!deps.assignedRecipientIds().includes(log.recipientId)) return deps.fail("RECIPIENT_NOT_ASSIGNED");
    return log;
  }

  /** 서버의 `assertEditable`: 작성자 아님 403, 교체·취소됨 또는 승인 뒤 409. */
  function editable(viewerId: string, log: MockVisitLog): Response | null {
    if (log.careWorkerId !== viewerId) return deps.fail("AUTH_ROLE_FORBIDDEN");
    if (!EDITABLE.includes(log.status)) return deps.fail("REPORT_STATUS_CONFLICT", { status: log.status });
    if (approvedDays.has(`${log.recipientId}|${log.fields.visitDate}`)) return deps.fail("REPORT_STATUS_CONFLICT", { status: log.status, reason: "REPORT_APPROVED" });
    return null;
  }

  async function create(req: Request): Promise<Response> {
    const who = staff(req, ["CARE_WORKER"]);
    if (who instanceof Response) return who;
    const parsed = VisitLogCreateRequest.safeParse(await bodyOf(req));
    if (!parsed.success) return zodFail(parsed.error.issues);
    const body = parsed.data;
    if (!deps.assignedRecipientIds().includes(body.recipientId)) return deps.fail("RECIPIENT_NOT_ASSIGNED");
    const input = applyVisitLogDefaults(body);
    const problems = findVisitLogProblems(input);
    if (!isVisitDateInRange(input.visitDate, todayKst(deps.now()), MOCK_BACKDATE_DAYS)) problems.push({ field: "visitDate", reason: "DATE_OUT_OF_RANGE" });
    if (problems.length > 0) return deps.fail("VALIDATION_FAILED", { fields: problems });

    const existing = [...logs.values()]
      .filter((l) => l.status === "CONFIRMED" && l.recipientId === body.recipientId && l.fields.visitDate === input.visitDate)
      .sort((a, b) => (a.confirmedAt ?? "").localeCompare(b.confirmedAt ?? ""))
      .at(-1);
    if (existing && body.duplicateResolution === null) return deps.fail("VISIT_LOG_DUPLICATE", { existingVisitLogId: existing.id });
    const applied = existing ? body.duplicateResolution : null;
    if (existing && applied === "KEEP_EXISTING") {
      return deps.ok({
        visitLogId: existing.id,
        status: "CONFIRMED",
        confirmedAt: existing.confirmedAt,
        duplicateResolution: applied,
        supersededVisitLogId: null,
        discardedVisitLogId: null,
      });
    }
    const values: Partial<Fields> & Record<string, unknown> = { ...input };
    for (const key of ["recipientId", "schemaVersion", "duplicateResolution"]) delete values[key];
    const log = record({ recipientId: body.recipientId, careWorkerId: who.viewerId, fields: { ...values, addressConfirmed: values.addressConfirmed ?? null } });
    insert(log);
    if (existing && applied === "REPLACE") {
      existing.status = "SUPERSEDED";
      existing.supersededById = log.id;
      existing.updatedAt = stamp();
    }
    return deps.ok(
      {
        visitLogId: log.id,
        status: "CONFIRMED",
        confirmedAt: log.confirmedAt,
        duplicateResolution: applied,
        supersededVisitLogId: applied === "REPLACE" ? existing!.id : null,
        discardedVisitLogId: null,
      },
      201,
    );
  }

  function get(req: Request, id: string): Response {
    const who = staff(req);
    if (who instanceof Response) return who;
    const log = visible(id);
    if (log instanceof Response) return log;
    return deps.ok(detail(who.viewerId, log));
  }

  async function update(req: Request, id: string): Promise<Response> {
    const who = staff(req, ["CARE_WORKER"]);
    if (who instanceof Response) return who;
    const parsed = VisitLogUpdateRequest.safeParse(await bodyOf(req));
    if (!parsed.success) return zodFail(parsed.error.issues);
    const log = visible(id);
    if (log instanceof Response) return log;
    const blocked = editable(who.viewerId, log);
    if (blocked) return blocked;
    const body = parsed.data;
    if (log.status === "CONFIRMED" && body.visitDate !== undefined && body.visitDate !== log.fields.visitDate) {
      return deps.fail("VALIDATION_FAILED", { fields: [{ field: "visitDate", reason: "NOT_EDITABLE" }] });
    }
    const merged = applyVisitLogDefaults({ ...log.fields, ...body }) as Fields;
    if (log.status === "CONFIRMED") {
      const problems = findVisitLogProblems(merged);
      if (problems.length > 0) return deps.fail("VALIDATION_FAILED", { fields: problems });
    }
    log.fields = { ...merged, addressConfirmed: merged.addressConfirmed ?? null };
    log.updatedAt = stamp();
    return deps.ok(detail(who.viewerId, log));
  }

  function cancel(req: Request, id: string): Response {
    const who = staff(req, ["CARE_WORKER"]);
    if (who instanceof Response) return who;
    const log = visible(id);
    if (log instanceof Response) return log;
    const blocked = editable(who.viewerId, log);
    if (blocked) return blocked;
    log.status = "CANCELLED";
    log.updatedAt = stamp();
    return deps.ok({ visitLogId: log.id, status: "CANCELLED" });
  }

  /** 서버의 `GET /visit-logs`: 배정된 대상자의 기록, 확인 전이 위, 방문일 최신순. 취소됨은 상태를 고를 때만. 쪽 나누기는 위치를 커서로 씁니다. */
  function list(req: Request, url: URL): Response {
    const who = staff(req);
    if (who instanceof Response) return who;
    const q = url.searchParams;
    const status = q.get("status");
    const source = q.get("source");
    const recipientId = q.get("recipientId");
    const from = q.get("from");
    const to = q.get("to");
    const limit = Number(q.get("limit") ?? 20);
    const offset = Number(q.get("cursor") ?? 0);
    const assigned = deps.assignedRecipientIds();
    const records = state.records
      .filter((l) => assigned.includes(l.recipientId))
      .filter((l) => (status ? l.status === status : l.status !== "CANCELLED"))
      .filter((l) => (source ? l.source === source : true))
      .filter((l) => (recipientId ? l.recipientId === recipientId : true))
      .filter((l) => (from ? (l.fields.visitDate ?? "") >= from : true))
      .filter((l) => (to ? (l.fields.visitDate ?? "") <= to : true))
      .sort((a, b) => Number(b.status === "DRAFT") - Number(a.status === "DRAFT") || (b.fields.visitDate ?? "").localeCompare(a.fields.visitDate ?? "") || b.createdAt.localeCompare(a.createdAt));
    const docs = !status && source !== "FORM" ? state.documentItems.filter((d) => assigned.includes(d.recipient.id) && (recipientId ? d.recipient.id === recipientId : true)) : [];
    const rows: VisitLogListItem[] = [
      ...docs,
      ...records.map(
        (l): VisitLogListItem => ({
          kind: "RECORD",
          visitLogId: l.id,
          recipient: { id: l.recipientId, name: deps.recipientNameOf(l.recipientId) },
          status: l.status,
          source: l.source,
          documentId: l.documentId ?? null,
          visitDate: l.fields.visitDate ?? "1970-01-01",
          startTime: l.fields.startTime,
          endTime: l.fields.endTime,
          serviceType: l.fields.serviceType,
          summary: { health: l.fields.health, mealStatus: l.fields.mealStatus, medication: l.fields.medication, emotion: l.fields.emotion },
          isMine: l.careWorkerId === who.viewerId,
          confirmedAt: l.confirmedAt,
          createdAt: l.createdAt,
        }),
      ),
    ];
    // 문서 줄과 확인 전 기록이 위에 오도록 확인 필요를 앞으로 보냅니다(안정 정렬).
    const attention = (r: VisitLogListItem) => (r.kind === "DOCUMENT" ? r.status !== "EXTRACTED" : r.status === "DRAFT");
    const ordered = [...rows.filter(attention), ...rows.filter((r) => !attention(r))];
    const page = ordered.slice(offset, offset + limit);
    const next = offset + limit < ordered.length ? String(offset + limit) : null;
    return deps.okList(page, next);
  }

  function schema(req: Request): Response {
    const who = staff(req);
    if (who instanceof Response) return who;
    const base = buildVisitLogSchemaResponse(MOCK_BACKDATE_DAYS);
    return deps.ok(schemaChange ? schemaChange(base) : base);
  }

  /** `/api/v1` 뒤 경로를 받아 안부확인 API면 응답을, 아니면 `null`을 돌려줍니다(확인 완료 `/confirmation`은 문서 mock 몫). */
  function handle(req: Request, path: string): Response | Promise<Response> | null {
    if (req.method === "GET" && path === "/visit-log-schema") return schema(req);
    if (req.method === "POST" && path === "/visit-logs") return create(req);
    if (req.method === "GET" && path === "/visit-logs") return list(req, new URL(req.url));
    const one = /^\/visit-logs\/([^/]+)$/.exec(path);
    if (one && req.method === "GET") return get(req, decodeURIComponent(one[1]!));
    if (one && req.method === "PATCH") return update(req, decodeURIComponent(one[1]!));
    const cancellation = /^\/visit-logs\/([^/]+)\/cancellation$/.exec(path);
    if (cancellation && req.method === "POST") return cancel(req, decodeURIComponent(cancellation[1]!));
    return null;
  }

  return { handle, state };
}

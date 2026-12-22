import type {
  ContactViewExtensionResponse,
  GuardianIncidentDetail,
  IncidentClipsResponse,
  IncidentDetail,
  IncidentListItem,
  IncidentListQuery,
  IncidentOutcomeRequest,
  Role,
  StateConfirmationResponse,
} from "@ai-care/contracts";
import { DateTime, LyingRule, OutcomeClassifiableStatus, RecordableActionType } from "@ai-care/contracts";
import {
  appErrorOf,
  createAuditLog,
  decodeCursor,
  emergencyAuditPolicyFromConfig,
  encodeCursor,
  includeTestRecords,
  validationFailed,
  notFound,
  withEmergencyAudit,
  type AuditFallbackInfo,
  type AuditLog,
  type DetectionConfig,
  type FieldCipher,
  type Logger,
} from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import { confirmIncidentState } from "@ai-care/shared/escalation";
import { CLIP_CLOSED_INCIDENT_STATUSES, clipExpiresAt } from "@ai-care/shared/jobs";
import { kstAge, recordIncidentEvent } from "@ai-care/shared/incident";
import { createOutboxContext } from "@ai-care/shared/queue";
import type { NotifyIncidentUpdated } from "@ai-care/shared/realtime";
import { refreshIncidentReportResult } from "@ai-care/shared/reports";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { assertRecipientAccess } from "../auth/assignment.js";
import { resultOf } from "./emergency-calls.service.js";
import type { CheckFalseAutoCalls } from "./false-auto-calls.js";
import {
  computeAccess,
  extendedUntil,
  isOpenStatus,
  type AccessConfig,
  type AccessInput,
  type ActionFact,
  type IncidentAccess,
} from "./incident-access.js";
import * as repo from "./incidents.repository.js";

// 사건 목록·상세·직전 10초 좌표·조치 뒤 열람 연장 (명세 03 F-INC-02·F-INC-05, 06장 3-4, 이슈 #130).
// 역할 확인은 라우터가, 배정 확인(`assertRecipientAccess`)은 이 서비스가 합니다(규약 5-5).
// 응답 필드는 역할별 허용 목록으로 하나씩 고릅니다(제외 목록 아님). 건강정보는 읽지도 않고, 상세 주소·전화번호는 열 수 있을 때만 복호화합니다.
// 로그와 감사 로그 `detail`에는 이름·주소·전화번호를 넣지 않습니다.

export interface IncidentsDeps {
  db: NodePgDatabase<typeof schema>;
  config: DetectionConfig;
  /** 상세 주소(`purpose=address`)·전화번호(`purpose=phone`) 복호화 */
  cipher: FieldCipher;
  logger: Logger;
  /** 주소·전화번호 열람의 감사 로그(비상 기록 대상). 생략하면 DB에 저장하는 기본 구현입니다. 시험에서 저장 실패를 흉내 낼 때 넘깁니다. */
  auditLog?: AuditLog;
  /** 비상 기록이 남을 때 부릅니다(운영 알림, `createFallbackOpsAlert`). 생략하면 서버 로그 `AUDIT_FALLBACK`만 남습니다. */
  onAuditFallback?: (info: AuditFallbackInfo) => void | Promise<void>;
  /** 연장이 커밋된 뒤 열린 화면에 `INCIDENT_UPDATED`를 보냅니다(#101). 생략하면 보내지 않습니다. */
  incidentUpdated?: NotifyIncidentUpdated;
  /** 영상 기능(LiveKit 설정)이 켜져 있는지(#182). 생략하면 꺼짐입니다. 열람 방이 아직 없을 때 `live.isVideoAvailable`에 씁니다. */
  isLiveVideoEnabled?: boolean;
  /**
   * 결과 분류에 오탐(`FALSE_ALARM`)을 저장해 커밋한 뒤 부릅니다: 잘못된 자동 신고 집계와 운영 알림(F-INC-04 6번, #677, `createFalseAutoCallCheck`).
   * 던지지 않는 함수를 넘깁니다. 생략하면 부르지 않습니다.
   */
  checkFalseAutoCalls?: CheckFalseAutoCalls;
}

export interface IncidentActor {
  userId: string;
  role: Role;
}


const iso = (date: Date | null): string | null => (date ? date.toISOString() : null);
const stepOf = (value: number | null): 1 | 2 | null => (value === 1 || value === 2 ? value : null);

const accessConfigOf = (config: DetectionConfig): AccessConfig => ({
  contactViewAfterCloseMin: config.incident.contact_view_after_close_min,
  contactViewExtendMin: config.incident.contact_view_extend_min,
  contactViewExtendMaxCount: config.incident.contact_view_extend_max_count,
  reopenWindowMin: config.incident.reopen_window_min,
});

// ── 조치 사실 ──

function factOf(action: repo.ActionRow): ActionFact {
  return { userId: action.userId, actionType: action.actionType, actedAt: action.actedAt };
}

/** 사건을 끝낸 현장 대응·119 신고 조치 가운데 가장 이른 것과, 가장 나중 조치 */
function actionFactsOf(actions: readonly repo.ActionRow[]): { closeAction: ActionFact | null; latestAction: ActionFact | null } {
  const closing = actions.find((action) => action.actionType === "ON_SITE" || action.actionType === "CALL_119");
  const latest = actions[actions.length - 1];
  return { closeAction: closing ? factOf(closing) : null, latestAction: latest ? factOf(latest) : null };
}

function accessInputOf(
  incident: Pick<repo.IncidentRow, "status" | "contactViewUntil" | "contactViewExtendCount" | "contactViewExtendedBy">,
  viewer: { userId: string; alertPriority: number | null },
  actions: readonly repo.ActionRow[],
  now: Date,
  reopenedIncidentId: string | null = null,
): AccessInput {
  return {
    now,
    status: incident.status,
    viewerId: viewer.userId,
    alertPriority: viewer.alertPriority,
    ...actionFactsOf(actions),
    contactViewUntil: incident.contactViewUntil,
    extendCount: incident.contactViewExtendCount,
    extendedBy: incident.contactViewExtendedBy,
    isReopened: reopenedIncidentId !== null,
  };
}

function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = map.get(key);
    if (list) list.push(item);
    else map.set(key, [item]);
  }
  return map;
}

// ── 카메라 ──

function camerasOf(rows: readonly repo.CameraRow[], isOpen: boolean): NonNullable<IncidentListItem["cameras"]> {
  // 가장 최근에 감지한 카메라를 앞에 둡니다. 진행 중일 때 그 카메라를 "지금 좌표가 잡히는" 카메라로 표시합니다.
  // 카메라별 실시간 좌표 상태는 DB에 없어(Redis 판정은 사건 단위) 감지 시각으로 대신합니다(PR 본문 "확인이 필요한 점").
  return [...rows]
    .sort((a, b) => b.detectedAt.getTime() - a.detectedAt.getTime() || a.deviceId.localeCompare(b.deviceId))
    .map((row, index) => ({ deviceId: row.deviceId, label: row.label, location: row.location, isTracking: isOpen && index === 0 }));
}

// ── 목록의 정렬 키 ──
// 키는 사건마다 정해진 값(묶음·마감·감지 시각·ID)이라 쪽 사이에 사건이 생기거나 끝나도 앞 쪽의 줄 번호가 밀리지 않습니다.
// 숫자 칸은 0으로 채워 문자열로 견줘도 숫자 순서가 되게 합니다.

const KEY_WIDTH = 15;
const MAX_KEY = 10 ** KEY_WIDTH - 1;
const pad = (n: number) => String(Math.min(MAX_KEY, Math.max(0, Math.trunc(n)))).padStart(KEY_WIDTH, "0");

/** 진행 중 묶음의 순서. 긴급 창(`ST-010`)과 같습니다: 위험 지속, 상태를 볼 수 없음, 누움 확인 요청, 회복 확인 대기 */
function activeGroupOf(candidate: Pick<repo.CandidateRow, "status" | "type" | "timerPhase">): 0 | 1 | 2 | 3 {
  if (candidate.status === "RECOVERY_PENDING") return 3;
  if (candidate.timerPhase === "UNOBSERVED") return 1;
  if (candidate.type === "LYING_LONG") return 2;
  return 0;
}

function keyOf(candidate: repo.CandidateRow, access: IncidentAccess, latestActionAt: Date | null): { section: 0 | 1 | 2; key: string } {
  if (isOpenStatus(candidate.status)) {
    // 진행 중: 묶음 → 마감이 이른 순(마감을 모르면 아래) → 감지가 이른 순
    const due = candidate.timerDueAt ? candidate.timerDueAt.getTime() : MAX_KEY;
    return { section: 0, key: `0:${activeGroupOf(candidate)}:${pad(due)}:${pad(candidate.detectedAt.getTime())}:${candidate.id}` };
  }
  if (access.view === "RESPONSE") {
    // 대응 중: 최근에 조치한 순
    return { section: 1, key: `1:${pad(MAX_KEY - (latestActionAt ?? candidate.detectedAt).getTime())}:${candidate.id}` };
  }
  // 지난 사건: 감지 최신순
  return { section: 2, key: `2:${pad(MAX_KEY - candidate.detectedAt.getTime())}:${candidate.id}` };
}

const CursorPayload = z.object({ k: z.string().min(1).max(200) });

/** 사건 목록을 부를 수 있는 역할 */
const LIST_ROLES = new Set<string>(["CARE_WORKER", "SOCIAL_WORKER", "ADMIN"]);

/** 관리자 목록의 커서: `a|묶음|감지 시각(마이크로초)|사건 ID`. 담당자 목록의 커서와 모양이 달라 서로 바꿔 쓸 수 없습니다. */
const ADMIN_CURSOR_PREFIX = "a|";
const AdminCursorParts = z.tuple([z.enum(["0", "1"]), z.iso.datetime({ offset: true }), z.uuid()]);

function adminCursorOf(key: string): repo.AdminPageCursor {
  const parts = AdminCursorParts.safeParse(key.startsWith(ADMIN_CURSOR_PREFIX) ? key.slice(ADMIN_CURSOR_PREFIX.length).split("|") : []);
  if (!parts.success) throw validationFailed([{ field: "cursor", reason: "invalid_cursor" }]);
  return { section: parts.data[0] === "0" ? 0 : 1, detectedAt: parts.data[1], id: parts.data[2] };
}

/** 관리자는 조회만 합니다(01장 7 S17). 사건 대응 화면·주소·조치·연장이 모두 닫힌 범위입니다. */
const ADMIN_ACCESS: IncidentAccess = { view: "RECORD", canAct: false, canSeeContact: false, contactViewUntil: null, canExtendContactView: false, call119Until: null, reopenUntil: null };

// ── 상세의 값 고르기 ──

/** `incidents.features`에서 숫자·불리언 값만 허용 목록으로 고릅니다. 누움 기준 키는 `lying`으로 따로 줍니다. */
function featuresOf(raw: unknown): Record<string, number | boolean> {
  const out: Record<string, number | boolean> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (key === "lyingRule" || key === "lyingSince") continue;
    if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) out[key] = value;
  }
  return out;
}

/** 목록 한 줄의 119 접수 기록. 사건이 끝난 뒤에도 그대로 줍니다(자동 119 뒤 현장 대응한 사건의 "119 신고됨"). */
function callOf(row: { trigger: NonNullable<IncidentListItem["emergencyCall"]>["trigger"]; acceptedAt: Date | null } | undefined): IncidentListItem["emergencyCall"] {
  return row ? { trigger: row.trigger, isAccepted: row.acceptedAt !== null } : null;
}

/** 모의 낙상의 표시(F-ADM-05, 06장 3-11). 관리자 응답에만 싣고, 모의 사건이 아니면 `null`입니다. 두 칸은 둘 다 있거나 둘 다 없습니다(07장 4-4). */
function mockFallOf(row: Pick<repo.ListPageRow, "mockFallScenario" | "mockFallRequestedBy">): NonNullable<IncidentListItem["mockFall"]> | null {
  return row.mockFallScenario !== null && row.mockFallRequestedBy !== null ? { scenario: row.mockFallScenario, requestedBy: row.mockFallRequestedBy } : null;
}

function lyingOf(raw: unknown): IncidentDetail["lying"] {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const rule = LyingRule.safeParse(record.lyingRule);
  const since = typeof record.lyingSince === "string" ? DateTime.safeParse(record.lyingSince) : null;
  if (!rule.success || !since?.success) return null;
  return { rule: rule.data, since: new Date(since.data).toISOString() };
}

/** 담당자 조치 없이 이 사유로 119에 넘어갔으면 보호자에게 "담당자가 응답하지 않습니다"를 보입니다(05장 `GD-020`). */
const NO_RESPONSE_TRIGGERS: ReadonlySet<string> = new Set(["NO_RESPONSE", "PUSH_FAILED", "UNOBSERVED"]);

export function createIncidentsService(deps: IncidentsDeps) {
  const { db, config, cipher, logger } = deps;
  const accessConfig = accessConfigOf(config);
  const isSummaryFresh = (incident: { postureSummary: string | null; postureSummaryAt: Date | null }): boolean =>
    incident.postureSummary !== null &&
    incident.postureSummaryAt !== null &&
    Date.now() - incident.postureSummaryAt.getTime() <= config.alert.recheck_summary_stale_sec * 1000;
  const auditPolicy = emergencyAuditPolicyFromConfig(config);
  const viewAudit = deps.auditLog ?? createAuditLog({ store: createAuditStore(db) });

  /** 이 사건을 볼 수 있는 배정이 있는지 확인하고(403) 호출한 사람의 배정을 돌려줍니다. */
  /**
   * 진행 중인 사건의 실시간 열람 시간(#182). 열람 방이 있으면 방의 만료 시각, 아직 없으면(아무도 열람하지 않음) 1차 알림 시각 + `live_link_ttl_min`입니다.
   * 닫혔거나 지났거나 1차 알림 전이면 `null`. 시각은 DB 시각입니다.
   */
  function liveWindowOf(
    step1NotifiedAt: Date | null,
    room: { expiresAt: Date; closedAt: Date | null; isVideoEnabled: boolean } | null,
    isVideoConsented: boolean,
    now: Date,
  ): { expiresAt: Date; isVideoAvailable: boolean } | null {
    if (room) {
      return room.closedAt === null && room.expiresAt.getTime() > now.getTime() ? { expiresAt: room.expiresAt, isVideoAvailable: room.isVideoEnabled } : null;
    }
    if (step1NotifiedAt === null) return null;
    const expiresAt = new Date(step1NotifiedAt.getTime() + config.incident.live_link_ttl_min * 60_000);
    return expiresAt.getTime() > now.getTime() ? { expiresAt, isVideoAvailable: deps.isLiveVideoEnabled === true && isVideoConsented } : null;
  }

  async function requireViewer(executor: repo.DbReader, actor: IncidentActor, recipientId: string): Promise<{ userId: string; alertPriority: number | null }> {
    await assertRecipientAccess(executor, actor, recipientId);
    const assignment = await repo.findViewerAssignment(executor, recipientId, actor.userId);
    if (!assignment) {
      // 관리자처럼 배정 없이 접근할 수 있는 역할은 이 API를 부를 수 없습니다(라우터가 담당자만 받음). 방어용입니다.
      throw appErrorOf("AUTH_ROLE_FORBIDDEN");
    }
    return { userId: actor.userId, alertPriority: assignment.alertPriority };
  }

  /** 주소와 전화번호를 복호화합니다. 풀지 못한 값은 `null`로 두고 주소를 못 풀었으면 `addressError`를 참으로 줍니다. 로그에 값을 남기지 않습니다. */
  async function revealContact(row: repo.DetailRow, traceId: string): Promise<{ addressDetail: string | null; addressError: boolean; phone: string | null }> {
    let addressDetail: string | null = null;
    let addressError = false;
    try {
      addressDetail = await cipher.decrypt("address", row.recipient.addressDetailEnc);
    } catch {
      addressError = true;
      logger.warn("상세 주소를 복호화하지 못함", { traceId, incidentId: row.incident.id });
    }
    let phone: string | null = null;
    if (row.recipient.phoneEnc) {
      try {
        phone = await cipher.decrypt("phone", row.recipient.phoneEnc);
      } catch {
        logger.warn("전화번호를 복호화하지 못함", { traceId, incidentId: row.incident.id });
      }
    }
    return { addressDetail, addressError, phone };
  }

  const service = {
    /**
     * 보호자의 `GET /incidents/{incidentId}`(`GD-020`). 연결 중이고 공유 알림이 켜진 대상자의 사건만 줍니다(03 F-LIVE-01, 04 F-MON-03, 부록 B 63번).
     * 담당자용 상세에서 값을 빼지 않고 필요한 값만 골라 담습니다(허용 목록). 주소·전화번호를 읽어 풀지 않습니다.
     */
    async guardianDetail(actor: IncidentActor, incidentId: string): Promise<GuardianIncidentDetail> {
      if (actor.role !== "GUARDIAN") throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      const row = await repo.findIncidentDetail(db, incidentId);
      if (!row) throw notFound();
      const { incident, recipient } = row;
      await assertRecipientAccess(db, actor, incident.recipientId);
      // 공유 알림이 꺼진 대상자는 연결되지 않은 것과 같은 응답을 씁니다(사건이 있다는 것을 알려 주지 않음).
      if (!recipient.isGuardianAlertEnabled) throw notFound();

      const [actions, statuses, call] = await Promise.all([
        repo.listActions(db, [incident.id]),
        repo.listChainNotificationStatuses(db, incident.id),
        repo.findEmergencyCall(db, incident.id),
      ]);
      // "상위 담당자에게 넘기기"는 조치 결과가 아니라 보호자에게 보이지 않습니다.
      const latest = actions.flatMap((a) => {
        const actionType = RecordableActionType.safeParse(a.actionType);
        return actionType.success ? [{ actionType: actionType.data, actedAt: a.actedAt.toISOString() }] : [];
      }).at(-1) ?? null;
      const isClosed = incident.status === "RESOLVED" || incident.status === "DISMISSED";
      return {
        id: incident.id,
        type: incident.type,
        status: incident.status,
        isTest: incident.isTest,
        detectedAt: incident.detectedAt.toISOString(),
        recipient: { id: recipient.id, name: recipient.name },
        staff: {
          isNotified: latest !== null || statuses.some((s) => s !== "QUEUED" && s !== "FAILED"),
          isAcknowledged: latest !== null || statuses.some((s) => s === "READ" || s === "ACTED"),
          action: latest,
        },
        isNoResponse: latest === null && call !== null && NO_RESPONSE_TRIGGERS.has(call.trigger),
        emergencyCall: call ? { result: resultOf(call) } : null,
        isClosed,
        isFalseAlarm: isClosed && (incident.outcome !== null ? incident.outcome === "FALSE_ALARM" : latest?.actionType === "FALSE_ALARM"),
      };
    },

    /**
     * `GET /incidents` — 담당자는 배정된 대상자의 사건만(진행 중 → 대응 중 → 지난 사건), 관리자는 자기 기관의 모든 사건(진행 중 → 지난 사건, F-ADM-02 `AD-060`).
     * 상세 주소·전화번호는 읽지 않습니다. 관리자 줄의 `myPermissions`는 늘 `RECORD`이고 주소 시각이 없습니다.
     * 모의 낙상의 표시(`mockFall`)는 관리자 줄에만 있습니다.
     */
    async list(actor: IncidentActor, query: IncidentListQuery): Promise<{ items: IncidentListItem[]; nextCursor: string | null }> {
      // 보호자에게는 주지 않습니다. 라우터의 역할 확인과 별도로 여기서 한 번 더 확인합니다(규약 5-5).
      if (!LIST_ROLES.has(actor.role)) throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      const isAdmin = actor.role === "ADMIN";
      const adminAfter = isAdmin && query.cursor ? adminCursorOf(decodeCursor(query.cursor, CursorPayload).k) : null;
      const after = !isAdmin && query.cursor ? decodeCursor(query.cursor, CursorPayload).k : null;
      const now = await repo.dbNow(db);
      const filter = {
        statuses: query.status,
        type: query.type,
        from: query.from ? new Date(query.from) : undefined,
        to: query.to ? new Date(query.to) : undefined,
        recipientId: query.recipientId,
        nextPhase: query.nextPhase,
        excludeTest: !includeTestRecords(query.isTest, "list"),
      };
      // 관리자: 정렬·커서·개수를 DB가 처리합니다(한 쪽에 `limit + 1`줄). 담당자: 배정된 대상자의 사건을 읽어 여기서 정렬합니다.
      let adminRows: Awaited<ReturnType<typeof repo.listAdminCandidates>> = [];
      if (isAdmin) {
        const agencyId = await repo.requireAdminAgencyId(db, actor.userId);
        adminRows = await repo.listAdminCandidates(db, { ...filter, agencyId, after: adminAfter, limit: query.limit + 1 });
      }
      const candidates: repo.CandidateRow[] = isAdmin ? adminRows : await repo.listCandidates(db, { ...filter, userId: actor.userId });

      // 관리자는 "대응 중"이 없어 정렬에 조치가 필요 없습니다.
      const closedIds = isAdmin ? [] : candidates.filter((c) => !isOpenStatus(c.status)).map((c) => c.id);
      const actionsByIncident = groupBy(await repo.listActions(db, closedIds), (a) => a.incidentId);
      const accessById = new Map<string, IncidentAccess>();
      const entries = candidates.map((candidate) => {
        const actions = actionsByIncident.get(candidate.id) ?? [];
        const access = isAdmin ? ADMIN_ACCESS : computeAccess(accessInputOf(candidate, { userId: actor.userId, alertPriority: candidate.alertPriority }, actions, now), accessConfig);
        accessById.set(candidate.id, access);
        const latest = actions[actions.length - 1];
        if (isAdmin) return { candidate, section: 0 as const, key: "" };
        return { candidate, ...keyOf(candidate, access, latest ? latest.actedAt : null) };
      });
      if (!isAdmin) entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

      const rest = after === null ? entries : entries.filter((entry) => entry.key > after);
      const page = rest.slice(0, query.limit);
      const lastAdmin = adminRows[page.length - 1];
      const nextCursor =
        rest.length <= query.limit
          ? null
          : isAdmin
            ? encodeCursor({ k: `${ADMIN_CURSOR_PREFIX}${lastAdmin!.section}|${lastAdmin!.detectedAtKey}|${lastAdmin!.id}` })
            : encodeCursor({ k: page[page.length - 1]!.key });

      const pageIds = page.map((entry) => entry.candidate.id);
      const [rows, cameraRows, actionRows, callRows] = await Promise.all([
        repo.listPageRows(db, pageIds),
        repo.listCameras(db, pageIds),
        repo.listActions(db, pageIds),
        repo.listEmergencyCalls(db, pageIds),
      ]);
      const rowById = new Map(rows.map((row) => [row.id, row]));
      const camerasById = groupBy(cameraRows, (c) => c.incidentId);
      const actionsById = groupBy(actionRows, (a) => a.incidentId);
      const callById = new Map(callRows.map((c) => [c.incidentId, c] as const));

      const items: IncidentListItem[] = [];
      for (const { candidate } of page) {
        const row = rowById.get(candidate.id);
        if (!row) continue; // 읽는 사이에 사라진 줄은 건너뜁니다(사건 행은 지우지 않으므로 보통 없습니다)
        const access = accessById.get(candidate.id)!;
        const latest = (actionsById.get(candidate.id) ?? []).at(-1);
        items.push({
          id: row.id,
          displayNo: row.displayNo,
          type: row.type,
          status: row.status,
          isTest: row.isTest,
          detectedAt: row.detectedAt.toISOString(),
          recipient: { id: row.recipientId, name: row.recipientName },
          cameras: camerasOf(camerasById.get(row.id) ?? [], isOpenStatus(row.status)),
          chain: { step: stepOf(row.currentStep), timer: row.timerPhase, dueAt: iso(row.timerDueAt) },
          action: latest ? { actionType: latest.actionType, actedAt: latest.actedAt.toISOString() } : null,
          outcome: row.outcome,
          emergencyCall: callOf(callById.get(row.id)),
          closeMethod: row.closeMethod,
          myPermissions: { view: access.view, contactViewUntil: iso(access.contactViewUntil) },
          // 담당자 응답에는 키를 두지 않습니다(06장 3-11).
          ...(isAdmin ? { mockFall: mockFallOf(row) } : {}),
        });
      }
      return { items, nextCursor };
    },

    /**
     * `GET /incidents/{incidentId}` — 배정된 담당자만(403). 주소·전화번호는 열 수 있을 때만 응답에 넣고, 넣을 때는
     * 권한 검사 → 복호화 → 감사 로그 저장 한 번(제한 시간 안) → 저장이 안 되면 비상 기록 후 응답입니다(F-OPS-05).
     */
    async detail(actor: IncidentActor, incidentId: string, traceId: string): Promise<IncidentDetail> {
      const row = await repo.findIncidentDetail(db, incidentId);
      if (!row) throw notFound();
      const { incident, recipient } = row;
      const viewer = await requireViewer(db, actor, incident.recipientId);
      const now = await repo.dbNow(db);

      const [actions, cameraRows, assignees, emergencyCall, report, guardianReadAt, liveRoom, resumedAt, myNotification, reopened, isStateConfirmed] = await Promise.all([
        repo.listActions(db, [incident.id]),
        repo.listCameras(db, [incident.id]),
        repo.listAssignees(db, incident.recipientId),
        repo.findEmergencyCall(db, incident.id),
        repo.findReport(db, incident.id),
        repo.findGuardianReadAt(db, incident.id),
        repo.findLiveRoom(db, incident.id),
        repo.findResumedAt(db, incident.id),
        repo.findMyChainNotification(db, incident.id, viewer.userId),
        repo.findReopenedIncidentIds(db, [incident.id]),
        incident.status === "RECOVERY_PENDING" ? repo.hasStateConfirmation(db, incident.id) : false,
      ]);
      const reopenedIncidentId = reopened.get(incident.id) ?? null;
      const access = computeAccess(accessInputOf(incident, viewer, actions, now, reopenedIncidentId), accessConfig);
      const isOpen = isOpenStatus(incident.status);
      const latest = actions[actions.length - 1];
      const live = isOpen ? liveWindowOf(incident.step1NotifiedAt, liveRoom, recipient.liveVideoConsentedAt !== null, now) : null;
      const isAlertAssignee = viewer.alertPriority === 1 || viewer.alertPriority === 2;

      const baseRecipient = {
        id: recipient.id,
        name: recipient.name,
        age: kstAge(recipient.birthDate, now),
        gender: recipient.gender,
        addressRegion: recipient.addressRegion,
      };
      let recipientBody: IncidentDetail["recipient"] = baseRecipient;
      if (access.canSeeContact) {
        const contact = await withEmergencyAudit({
          audit: viewAudit,
          logger,
          // 주소와 전화번호를 한 응답으로 주므로 감사 로그도 한 줄(`INCIDENT_ADDRESS_VIEWED`)입니다. 두 줄로 나누면 비상 기록도 두 줄이 됩니다.
          entry: { action: "INCIDENT_ADDRESS_VIEWED", actor: { type: "USER", id: actor.userId }, targetId: incident.id, traceId, detail: { scope: "ADDRESS_AND_CONTACT", phase: isOpen ? "OPEN" : "RESPONDING" } },
          timeoutMs: auditPolicy.timeoutMs,
          authorize: () => assertRecipientAccess(db, actor, incident.recipientId),
          run: () => revealContact(row, traceId),
          onFallback: deps.onAuditFallback,
        });
        recipientBody = { ...baseRecipient, ...contact };
      }

      const isClosed = incident.status === "RESOLVED" || incident.status === "DISMISSED";
      return {
        id: incident.id,
        displayNo: incident.displayNo,
        type: incident.type,
        status: incident.status,
        escalationMode: incident.escalationMode,
        isTest: incident.isTest,
        detectedAt: incident.detectedAt.toISOString(),
        recipient: recipientBody,
        cameras: camerasOf(cameraRows, isOpen),
        detection: {
          // 도움 요청은 점수 대신 "도움 요청 버튼"으로 표시합니다.
          score: incident.type === "HELP_REQUEST" ? null : incident.score,
          verification: incident.verification,
          features: featuresOf(incident.features),
        },
        chain: {
          step: stepOf(incident.currentStep),
          timer: incident.timerPhase,
          dueAt: iso(incident.timerDueAt),
          recheckResult: incident.recheckResult,
          // 감지 폰이 보낸 자세 요약을 받은 지 `alert.recheck_summary_stale_sec` 안이면 실시간 좌표 경로가 끊긴 것으로 봅니다(F-ESC-11).
          // 폰이 요약을 더 보내지 않으면 낡은 요약을 현재 상태처럼 보이지 않게 비웁니다(#177 검토).
          observation: isSummaryFresh(incident)
            ? { isRealtimeOk: false, postureSummary: incident.postureSummary }
            : { isRealtimeOk: true, postureSummary: null },
        },
        guardian: { isAlertEnabled: recipient.isGuardianAlertEnabled, readAt: iso(guardianReadAt) },
        live: live ? { expiresAt: live.expiresAt.toISOString(), isVideoAvailable: live.isVideoAvailable } : null,
        action: latest
          ? { id: latest.id, actionType: latest.actionType, actedBy: latest.userId, actedByName: latest.userName, actedAt: latest.actedAt.toISOString() }
          : null,
        outcome: incident.outcome,
        falseAlarmReason: incident.falseAlarmReason,
        close: isClosed
          ? {
              closeMethod: incident.closeMethod,
              closedAt: (incident.closedAt ?? latest?.actedAt ?? incident.detectedAt).toISOString(),
              closedBy: incident.closedBy,
              // 회복 확인 대기 중 이어진 새 사건(`RESOLVED`) 또는 오탐 취소로 만든 새 사건(`DISMISSED`, F-INC-09). 한 사건에 둘이 함께 생기지 않습니다.
              linkedIncidentId: incident.nextIncidentId ?? reopenedIncidentId,
            }
          : null,
        emergencyCall: emergencyCall ? { trigger: emergencyCall.trigger, isAccepted: emergencyCall.acceptedAt !== null, acceptedAt: iso(emergencyCall.acceptedAt) } : null,
        // 늦게 온 기록일 때만 값입니다. 저장된 `late_by_sec`은 제때 온 기록에도 보낸 때 − 확정한 때가 들어 있어(0 포함), 기준(`alert.stale_message_min`)을 넘길 때만 내려 줍니다(06장 3-4).
        lateBySec: incident.lateBySec !== null && incident.lateBySec > config.alert.stale_message_min * 60 ? incident.lateBySec : null,
        resumedAt: iso(resumedAt),
        // 회복 확인 대기가 된 세 길(움직임 회복, 재확인 회복, "상태 확인됨")은 모두 그 시각을 `chain_stopped_at`에 남깁니다.
        recovery:
          incident.status === "RECOVERY_PENDING" && incident.chainStoppedAt
            ? { by: isStateConfirmed ? "STAFF_CONFIRMED" : "MOVEMENT", at: incident.chainStoppedAt.toISOString() }
            : null,
        assignees: assignees.flatMap((a) => (a.order === 1 || a.order === 2 ? [{ order: a.order, name: a.name }] : [])),
        lying: lyingOf(incident.features),
        report: report ? { id: report.id, status: report.status } : null,
        // 호출한 담당자 본인의 가장 최근 체인 알림. 앱이 푸시 없이 `ST-020`을 열 때 열람 보고에 씁니다(F-NTF-03). 사건 상세를 부른 것은 `READ`로 기록하지 않습니다.
        myNotification,
        myPermissions: {
          canAct: access.canAct,
          // 실시간 열람 연장(#182): 사건이 진행 중이고 열람 시간이 남아 있으며 연장 횟수가 남은 1·2차 담당자만.
          canExtendLive: live !== null && isAlertAssignee && (liveRoom?.extendCount ?? 0) < config.incident.live_extend_max_count,
          view: access.view,
          contactViewUntil: iso(access.contactViewUntil),
          canExtendContactView: access.canExtendContactView,
          call119Until: iso(access.call119Until),
          reopenUntil: iso(access.reopenUntil),
        },
        reopenedFromId: incident.reopenedFromId,
      };
    },

    /**
     * `GET /incidents/{incidentId}/clips` — 직전 10초 좌표. 보존 기간(보고서 승인 뒤, 보고서가 없거나 승인 전이면 종료 뒤 `retention.clip_after_report_day`일,
     * 어떤 경우든 종료 뒤 `retention.clip_max_after_close_day`일까지)이 지나면 좌표 행이 남아 있어도 내주지 않고 `isExpired`를 참으로 줍니다.
     * 지우는 일은 정기 작업이 하고, 기한은 정기 작업과 같은 `clipExpiresAt`으로 셉니다(#639).
     */
    async clips(actor: IncidentActor, incidentId: string): Promise<IncidentClipsResponse> {
      const row = await repo.findIncidentDetail(db, incidentId);
      if (!row) throw notFound();
      const { incident } = row;
      await requireViewer(db, actor, incident.recipientId);
      const now = await repo.dbNow(db);

      const [report, actions] = await Promise.all([repo.findReport(db, incident.id), repo.listActions(db, [incident.id])]);
      const isClosed = (CLIP_CLOSED_INCIDENT_STATUSES as readonly string[]).includes(incident.status);
      const lastActedAt = actions.reduce<Date | null>((latest, action) => (latest === null || action.actedAt > latest ? action.actedAt : latest), null);
      const expiresAt = clipExpiresAt(
        { closedAt: isClosed ? (incident.closedAt ?? lastActedAt) : null, reportApprovedAt: report?.approvedAt ?? null },
        config.retention,
      );
      if (expiresAt && now.getTime() >= expiresAt.getTime()) {
        return { isExpired: true, expiresAt: expiresAt.toISOString(), clips: [] };
      }

      const [rows, detectingIds] = await Promise.all([repo.listClips(db, incident.id), repo.listDetectingDeviceIds(db, incident.id)]);
      const detecting = new Set(detectingIds);
      return {
        isExpired: false,
        expiresAt: iso(expiresAt),
        clips: rows.map((clip) => ({
          deviceId: clip.deviceId,
          label: clip.label,
          isDetected: detecting.has(clip.deviceId),
          fps: clip.fps,
          startAt: clip.startAt.toISOString(),
          frames: clip.frames as IncidentClipsResponse["clips"][number]["frames"],
          schemaVersion: clip.schemaVersion,
          landmarkModel: clip.landmarkModel,
        })),
      };
    },

    /**
     * `POST /incidents/{incidentId}/contact-view-extensions` — 조치한 본인만, 끝나기 10분 전부터, 설정한 횟수까지.
     * 끝난 뒤·횟수 초과·너무 이른 요청·조치하지 않은 사람은 409 `CONTACT_VIEW_EXTEND_NOT_ALLOWED`입니다(배정되지 않았으면 403).
     * 연장, 감사 로그(`CONTACT_VIEW_EXTENDED`), 사건 이력은 한 트랜잭션입니다. 커밋 뒤 `INCIDENT_UPDATED`를 보냅니다.
     * 연장 규칙은 "보안 확인 전"입니다(회의1202 31번).
     */
    async extendContactView(actor: IncidentActor, incidentId: string, traceId: string): Promise<ContactViewExtensionResponse> {
      const result = await db.transaction(async (tx) => {
        const row = await repo.lockIncident(tx, incidentId);
        if (!row) throw notFound();
        const { incident } = row;
        const viewer = await requireViewer(tx, actor, incident.recipientId);
        const now = await repo.dbNow(tx);
        const actions = await repo.listActions(tx, [incident.id]);
        const access = computeAccess(accessInputOf(incident, viewer, actions, now), accessConfig);
        if (!access.canExtendContactView || access.contactViewUntil === null) {
          throw appErrorOf("CONTACT_VIEW_EXTEND_NOT_ALLOWED");
        }
        const extendCount = incident.contactViewExtendCount ?? 0;
        const newUntil = extendedUntil(access.contactViewUntil, accessConfig);
        const isUpdated = await repo.extendContactView(tx, { incidentId: incident.id, expectedExtendCount: extendCount, newUntil, userId: actor.userId });
        if (!isUpdated) {
          throw appErrorOf("CONTACT_VIEW_EXTEND_NOT_ALLOWED");
        }
        await createAuditLog({ store: createAuditStore(tx) }).record({
          action: "CONTACT_VIEW_EXTENDED",
          actor: { type: "USER", id: actor.userId },
          targetId: incident.id,
          result: "SUCCESS",
          detail: { extendCount: extendCount + 1, extendMin: config.incident.contact_view_extend_min },
          traceId,
        });
        await recordIncidentEvent(tx, {
          incidentId: incident.id,
          kind: "CONTACT_VIEW_EXTENDED",
          detail: { extendCount: extendCount + 1, extendMin: config.incident.contact_view_extend_min },
        });
        return { incident, now, response: { contactViewUntil: newUntil.toISOString(), extendCount: extendCount + 1 } };
      });

      // 커밋된 뒤에만 보냅니다. 보내지 못해도 연장은 이미 끝난 일이라 던지지 않습니다(notifier가 던지지 않음).
      await deps.incidentUpdated?.({
        incidentId: result.incident.id,
        recipientId: result.incident.recipientId,
        status: result.incident.status,
        step: stepOf(result.incident.currentStep),
        isNew: false,
        updatedAt: result.now,
        traceId,
      });
      return result.response;
    },

    /**
     * `POST /incidents/{incidentId}/state-confirmations` — "상태 확인됨"(F-ESC-10 4번, #129). 이 대상자의 1·2차 담당자만 부릅니다.
     * 사건 행을 잠근 트랜잭션에서 "상태를 볼 수 없음"인 사건만 `RECOVERY_PENDING`으로 바꿔 체인을 멈춥니다(회복 통보 없음). 주기 점검·좌표 풀림과 같은 행을 잠그므로 한쪽만 이깁니다.
     * 이미 풀렸거나 "상태를 볼 수 없음"이 아닌 진행 중 사건은 바꾸지 않고 `isConfirmed: false`, 끝난 사건은 409 `INCIDENT_ALREADY_CLOSED`입니다.
     * 사건 이력(`UNOBSERVED`, 사유 `STATE_CONFIRMED`)은 같은 트랜잭션에 남고, 커밋 뒤 `INCIDENT_UPDATED`를 보냅니다.
     * 바꿨으면 같은 트랜잭션에 감사 로그 `INCIDENT_STATE_CONFIRMED`를 남깁니다. 저장하지 못하면 상태도 바뀌지 않아 체인이 그대로 이어집니다(비상 기록 대상 아님).
     */
    async confirmState(actor: IncidentActor, incidentId: string, traceId: string): Promise<StateConfirmationResponse> {
      const result = await db.transaction(async (tx) => {
        const row = await repo.lockIncident(tx, incidentId);
        if (!row) throw notFound();
        const { incident } = row;
        await assertRecipientAccess(tx, actor, incident.recipientId);
        const assignment = await repo.findViewerAssignment(tx, incident.recipientId, actor.userId);
        if (!assignment || (assignment.alertPriority !== 1 && assignment.alertPriority !== 2)) {
          throw appErrorOf("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status });
        }
        if (!isOpenStatus(incident.status)) {
          throw appErrorOf("INCIDENT_ALREADY_CLOSED", { status: incident.status });
        }
        const now = await repo.dbNow(tx);
        const confirmed = await confirmIncidentState(createOutboxContext(tx), { alert: config.alert }, { incident, userId: actor.userId, now });
        if (confirmed.kind === "CONFIRMED") {
          await createAuditLog({ store: createAuditStore(tx) }).record({
            action: "INCIDENT_STATE_CONFIRMED",
            actor: { type: "USER", id: actor.userId },
            targetId: incident.id,
            result: "SUCCESS",
            detail: { fromStatus: incident.status, toStatus: confirmed.change.status },
            traceId,
          });
        }
        return { incident, now, confirmed };
      });
      if (result.confirmed.kind !== "CONFIRMED") {
        return { incidentId: result.incident.id, isConfirmed: false, status: result.incident.status };
      }
      const toStatus = result.confirmed.change.status;
      logger.info("상태 확인됨으로 상태를 볼 수 없음을 풂", { traceId, incidentId: result.incident.id });
      await deps.incidentUpdated?.({ ...result.confirmed.change, isNew: false });
      return { incidentId: result.incident.id, isConfirmed: true, status: toStatus };
    },

    /**
     * `PUT /incidents/{incidentId}/outcome` — 결과 분류(F-INC-04, 06장 2, #160). 그 대상자의 1·2차 배정자와 배정된 사회복지사(SW)만 저장합니다.
     * 배정되지 않았으면 404 `RESOURCE_NOT_FOUND`, 배정됐지만 1·2차도 사회복지사도 아니면 403 `AUTH_ROLE_FORBIDDEN`입니다.
     * 끝난 사건(`RESOLVED`·`DISMISSED`, 계약 `OutcomeClassifiableStatus`)만 받고 그 밖은 409 `INCIDENT_NOT_CLOSED`(`details.status`)입니다.
     * 사건 잠금 → 조건부 업데이트 → 감사 로그 `INCIDENT_RESULT_CLASSIFIED`가 한 트랜잭션이라, 감사 로그를 남기지 못하면 결과도 저장되지 않습니다.
     * 다시 저장(덮어쓰기)도 받습니다. 모델 출력이나 점수로 채우지 않고 사람이 보낸 값만 씁니다(F-INC-04 7번).
     * 응답은 저장한 뒤의 사건 상세입니다(계약 `IncidentOutcomeResponse`).
     */
    async classifyOutcome(actor: IncidentActor, incidentId: string, body: IncidentOutcomeRequest, traceId: string): Promise<IncidentDetail> {
      const saved = await db.transaction(async (tx) => {
        const row = await repo.lockIncident(tx, incidentId);
        if (!row) throw notFound();
        const { incident } = row;
        const viewer = await requireViewer(tx, actor, incident.recipientId);
        const isAlertAssignee = viewer.alertPriority === 1 || viewer.alertPriority === 2;
        if (!isAlertAssignee && actor.role !== "SOCIAL_WORKER") {
          throw appErrorOf("AUTH_ROLE_FORBIDDEN");
        }
        const classifiable = OutcomeClassifiableStatus.safeParse(incident.status);
        if (!classifiable.success) {
          throw appErrorOf("INCIDENT_NOT_CLOSED", { status: incident.status });
        }
        const now = await repo.dbNow(tx);
        const isSaved = await repo.saveOutcome(tx, {
          incidentId: incident.id,
          statuses: OutcomeClassifiableStatus.options,
          outcome: body.outcome,
          falseAlarmReason: body.falseAlarmReason,
          userId: actor.userId,
          at: now,
        });
        if (!isSaved) {
          // 행을 잠근 뒤라 보통 일어나지 않습니다. 일어나면 감사 로그도 남기지 않고 지금 상태를 알립니다.
          throw appErrorOf("INCIDENT_NOT_CLOSED", { status: incident.status });
        }
        await createAuditLog({ store: createAuditStore(tx) }).record({
          action: "INCIDENT_RESULT_CLASSIFIED",
          actor: { type: "USER", id: actor.userId },
          targetId: incident.id,
          result: "SUCCESS",
          detail: {
            outcome: body.outcome,
            falseAlarmReason: body.falseAlarmReason,
            previousOutcome: incident.outcome,
            previousFalseAlarmReason: incident.falseAlarmReason,
          },
          traceId,
        });
        // 검토 대기 중인 사건 보고서의 결과 확인도 같은 트랜잭션에서 맞춥니다(#159).
        await refreshIncidentReportResult(tx, incident.id);
        return { incident, now };
      });

      logger.info("결과 분류를 저장", { traceId, incidentId: saved.incident.id, outcome: body.outcome });
      // 커밋된 뒤에만 보냅니다. 열린 화면(목록·상세)이 결과를 다시 읽게 합니다. 보내지 못해도 저장은 끝난 일이라 던지지 않습니다.
      await deps.incidentUpdated?.({
        incidentId: saved.incident.id,
        recipientId: saved.incident.recipientId,
        status: saved.incident.status,
        step: stepOf(saved.incident.currentStep),
        isNew: false,
        updatedAt: saved.now,
        traceId,
      });
      if (body.outcome === "FALSE_ALARM") {
        await deps.checkFalseAutoCalls?.(saved.incident.recipientId, traceId);
      }
      return service.detail(actor, incidentId, traceId);
    },
  };
  return service;
}

export type IncidentsService = ReturnType<typeof createIncidentsService>;

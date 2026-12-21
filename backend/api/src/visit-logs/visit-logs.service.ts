import {
  VISIT_LOG_ADMIN_FIELD_NAMES,
  VISIT_LOG_SENSITIVE_FIELD_NAMES,
  VISIT_LOG_SCHEMA_VERSION,
  VisitLogInputFieldName,
  applyVisitLogDefaults,
  buildVisitLogSchemaResponse,
  findVisitLogProblems,
  isVisitDateInRange,
  type DuplicateResolution,
  type Role,
  type VisitLogAdminDetail,
  type VisitLogListItem,
  type VisitLogListQuery,
  type VisitLogCancellationResponse,
  type VisitLogCreateRequest,
  type VisitLogDetail,
  type VisitLogProblem,
  type VisitLogSaveResponse,
  type VisitLogSchemaResponse,
  type VisitLogSensitiveView,
  type VisitLogUpdateRequest,
} from "@ai-care/contracts";
import { createAuditLog, decodeCursor, encodeCursor } from "@ai-care/shared";
import { appErrorOf, notFound, validationFailed, type Logger } from "@ai-care/shared";
import { createAuditStore, schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { onVisitLogChanged, type VisitLogChange, type VisitLogChangedHook } from "@ai-care/shared/reports";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { recordSensitiveView } from "../audit-logs/sensitive-view.js";
import { assertRecipientAccess } from "../auth/assignment.js";
import { z } from "zod";
import * as repo from "./visit-logs.repository.js";

// 안부확인 입력 (명세 04 F-VLOG-01·02·05, 06장 2-5·3-6, 이슈 #114).
// - 검증은 contracts의 입력 항목 정의(zod, 라우터)와 조건 규칙(`findVisitLogProblems`)으로만 합니다. 서버에 정의를 따로 두지 않습니다.
// - 같은 대상자·같은 날짜의 확정 기록이 있으면 409 `VISIT_LOG_DUPLICATE`이고, `duplicateResolution`으로 다시 보내면 고른 대로 처리합니다.
//   PDF 확인 완료(`confirmation.service.ts`)도 같은 함수(`resolveDuplicate`)를 씁니다.
// - 수정·취소는 그 날짜의 일일 리포트가 승인되기 전까지 작성자만 하고, 감사 로그와 같은 트랜잭션입니다. 기록을 지우지 않습니다.
// - 승인된 날짜에는 새 기록 저장·확인 완료·교체·"둘 다 유지"도 409입니다(#895, `assertDateOpen`). 승인과 같은 (대상자, 날짜) 잠금 안에서 확인합니다.
// - 저장·수정·취소 뒤에는 "기록 변경" 자리(`onVisitLogChanged`, #116이 붙임)를 부릅니다. 보고서를 다시 만들지 않습니다.

export interface VisitLogsDeps {
  db: NodePgDatabase<typeof schema>;
  logger: Logger;
  /** 소급 입력 기간(일). 설정 `visit_log.backdate_days`(#398). 날짜 검사와 정의 조회 응답 `backdateDays`가 같은 값을 씁니다. */
  backdateDays: number;
  /** "기록 변경" 자리. 시험에서 바꿔 끼웁니다. 기본은 아무것도 하지 않는 함수입니다. */
  onChanged?: VisitLogChangedHook;
}

export interface VisitLogActor {
  userId: string;
  role: Role;
}

type Row = repo.VisitLogRow;
type Fields = VisitLogDetail["fields"];
type Tx = DbExecutor;

const FIELD_NAMES = VisitLogInputFieldName.options;
const EDITABLE_STATUSES: readonly Row["status"][] = ["DRAFT", "CONFIRMED"];

/** `time` 칸은 `HH:mm:ss`로 읽히므로 `HH:mm`으로 줄입니다. */
const hhmm = (value: string | null): string | null => (value === null ? null : value.slice(0, 5));

/** DB 행 → 입력 항목 값. 칸 이름은 정의와 같습니다. */
export function fieldsOf(row: Row): Fields {
  const out: Record<string, unknown> = {};
  for (const name of FIELD_NAMES) {
    out[name] = (row as Record<string, unknown>)[name] ?? null;
  }
  out.startTime = hhmm(row.startTime);
  out.endTime = hhmm(row.endTime);
  return out as Fields;
}

/** 입력 항목 값 → DB 칸. 정의에 있는 칸만 옮깁니다. */
function columnsOf(fields: Partial<Fields>): repo.VisitLogSet {
  const out: Record<string, unknown> = {};
  for (const name of FIELD_NAMES) {
    if (name in fields) out[name] = (fields as Record<string, unknown>)[name] ?? null;
  }
  return out as repo.VisitLogSet;
}

const CursorPayload = z.object({ d: z.boolean(), v: z.string().min(1), c: z.string().min(1), i: z.uuid() });
/** 문서 줄은 기록보다 앞에 옵니다. 문서를 읽는 동안의 커서이고, 문서가 끝나면 기록 커서(`CursorPayload`)로 바뀝니다. */
const DocumentCursorPayload = z.object({ k: z.literal("DOCUMENT"), c: z.string().min(1), i: z.uuid() });
const ListCursorPayload = z.union([DocumentCursorPayload, CursorPayload]);

/** 관리자 응답의 입력 항목. 허용 목록의 칸만 옮깁니다(규약 5-5). 메모·체온·혈압은 칸 자체가 없습니다. */
function adminFieldsOf(row: Row): VisitLogAdminDetail["fields"] {
  const all = fieldsOf(row) as Record<string, unknown>;
  return Object.fromEntries(VISIT_LOG_ADMIN_FIELD_NAMES.map((name) => [name, all[name]])) as VisitLogAdminDetail["fields"];
}

/** 펼치기(#154)로 주는 칸. 허용 목록(`VISIT_LOG_SENSITIVE_FIELD_NAMES`)의 칸만 옮깁니다. */
function sensitiveFieldsOf(row: Row): VisitLogSensitiveView["fields"] {
  const all = fieldsOf(row) as Record<string, unknown>;
  return Object.fromEntries(VISIT_LOG_SENSITIVE_FIELD_NAMES.map((name) => [name, all[name]])) as VisitLogSensitiveView["fields"];
}

const throwIfProblems = (problems: VisitLogProblem[]): void => {
  if (problems.length > 0) throw validationFailed(problems.map(({ field, reason }) => ({ field, reason })));
};

const duplicateError = (existingVisitLogId: string) => appErrorOf("VISIT_LOG_DUPLICATE", { existingVisitLogId });

const approvedError = (status: string) =>
  appErrorOf("REPORT_STATUS_CONFLICT", { status, reason: "REPORT_APPROVED" }, "그 날짜의 일일 리포트가 승인되어 기록을 저장·수정·취소할 수 없습니다.");

/**
 * 그 날짜의 기록을 바꾸기 직전 확인(#895). 트랜잭션 안에서 `lockRecipientDate` 뒤에 부릅니다.
 * 일일 리포트가 승인됐으면 409 `REPORT_STATUS_CONFLICT`(`reason: REPORT_APPROVED`)이고, 아니면 확정 기록이 바뀔 때 그 리포트에 "입력이 바뀜"을 켭니다.
 * 승인도 같은 잠금을 잡으므로(`reports.service.ts`), 승인과 기록 변경은 한쪽이 끝난 뒤에 다른 쪽이 이 확인을 합니다.
 * 수정·취소뿐 아니라 새 기록 저장, 확인 완료, "새 기록으로 교체"·"둘 다 유지"도 이 확인을 거칩니다.
 */
export async function assertDateOpen(
  tx: Tx,
  recipientId: string,
  visitDate: string,
  opts: { status: string; changesConfirmed: boolean },
): Promise<void> {
  if (await repo.isDailyReportApproved(tx, recipientId, visitDate)) throw approvedError(opts.status);
  // 확인 전 초안(`DRAFT`)은 보고서에 쓰지 않으므로, 초안만 바꿀 때는 표시를 켜지 않습니다.
  if (opts.changesConfirmed) await repo.markDailyReportInputChanged(tx, recipientId, visitDate);
}

export interface DuplicateOutcome {
  /** 기존 확정 기록. 없으면 `undefined`입니다. */
  existing: Row | undefined;
  /** 실제로 적용한 선택. 중복이 없었으면 `null`입니다. */
  applied: DuplicateResolution | null;
}

/**
 * 중복 판정(F-VLOG-05). 트랜잭션 안에서 `lockRecipientDate` 뒤에 부릅니다.
 * 같은 대상자·같은 날짜의 확정 기록이 있는데 선택이 없으면 409 `VISIT_LOG_DUPLICATE`(`details.existingVisitLogId`)를 던집니다.
 */
export async function resolveDuplicate(tx: Tx, recipientId: string, visitDate: string, resolution: DuplicateResolution | null): Promise<DuplicateOutcome> {
  await repo.lockRecipientDate(tx, recipientId, visitDate);
  const existing = await repo.findLatestConfirmed(tx, recipientId, visitDate);
  if (!existing) return { existing: undefined, applied: null };
  if (resolution === null) throw duplicateError(existing.id);
  return { existing, applied: resolution };
}

/** `REPLACE`: 기존 기록을 `SUPERSEDED`로 바꾸고 새 기록을 가리킵니다. 지우지 않습니다. 이미 바뀌었으면 409로 되돌립니다. */
export async function supersede(tx: Tx, existing: Row, newId: string): Promise<void> {
  const done = await repo.updateVisitLogIfStatus(tx, existing.id, "CONFIRMED", { status: "SUPERSEDED", supersededById: newId });
  if (!done) throw duplicateError(existing.id);
}

/** 주소 확인 "아니오"로 확정하면 대상자에 "주소 확인 필요"를 남깁니다(부록 B 111번, 할 일 8). */
export async function markAddressIfNeeded(tx: Tx, recipientId: string, addressConfirmed: boolean | null | undefined): Promise<void> {
  if (addressConfirmed === false) await repo.markAddressCheckRequired(tx, recipientId);
}

export function createVisitLogsService(deps: VisitLogsDeps) {
  const { db, logger } = deps;
  const onChanged = deps.onChanged ?? onVisitLogChanged;
  const auditOf = (executor: Tx) => createAuditLog({ store: createAuditStore(executor) });

  /** 변경 자리는 기록 저장을 되돌리지 않습니다. 실패하면 남기고 넘어갑니다. */
  async function notify(changes: VisitLogChange[]): Promise<void> {
    for (const change of changes) {
      try {
        await onChanged(change);
      } catch (error) {
        logger.warn("안부확인 기록 변경 후속 처리 실패", { traceId: change.traceId, visitLogId: change.visitLogId, kind: change.kind, err: error });
      }
    }
  }

  /** 없으면 404, 배정되지 않은 대상자면 403 `RECIPIENT_NOT_ASSIGNED`. */
  async function loadVisible(actor: VisitLogActor, visitLogId: string): Promise<Row> {
    const row = await repo.findVisitLog(db, visitLogId);
    if (!row) throw notFound();
    await assertRecipientAccess(db, actor, row.recipientId);
    return row;
  }

  /** 작성자이고, 고칠 수 있는 상태이고, 그 날짜 일일 리포트가 승인 전인지. */
  async function canEdit(actor: VisitLogActor, row: Row): Promise<boolean> {
    if (row.careWorkerId !== actor.userId || !EDITABLE_STATUSES.includes(row.status)) return false;
    return !(await repo.isDailyReportApproved(db, row.recipientId, row.visitDate));
  }

  /** 수정·취소 전 확인. 작성자가 아니면 403, 상태가 맞지 않거나 승인 뒤면 409. */
  async function assertEditable(actor: VisitLogActor, row: Row): Promise<void> {
    if (row.careWorkerId !== actor.userId) {
      throw appErrorOf("AUTH_ROLE_FORBIDDEN", null, "작성한 사람만 고치거나 취소할 수 있습니다.");
    }
    if (!EDITABLE_STATUSES.includes(row.status)) {
      throw appErrorOf("REPORT_STATUS_CONFLICT", { status: row.status }, "이미 교체되었거나 취소된 기록입니다.");
    }
    // 빠른 거절. 승인과 겹치는 경우는 트랜잭션 안의 `assertDateOpen`이 다시 봅니다.
    if (await repo.isDailyReportApproved(db, row.recipientId, row.visitDate)) throw approvedError(row.status);
  }

  async function toDetail(actor: VisitLogActor, row: Row): Promise<VisitLogDetail> {
    // 응답 칸은 허용 목록입니다(규약 5-5). 새 칸은 여기에 적어야 나갑니다.
    return {
      visitLogId: row.id,
      recipientId: row.recipientId,
      careWorkerId: row.careWorkerId,
      status: row.status,
      source: row.source,
      documentId: row.documentId,
      schemaVersion: row.schemaVersion,
      fields: fieldsOf(row),
      confirmedAt: row.confirmedAt ? row.confirmedAt.toISOString() : null,
      supersededById: row.supersededById,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      myPermissions: { canEdit: await canEdit(actor, row) },
    };
  }

  const toListItem = (actor: VisitLogActor, row: repo.VisitLogListRow): VisitLogListItem => ({
    kind: "RECORD",
    visitLogId: row.id,
    recipient: { id: row.recipientId, name: row.recipientName },
    status: row.status,
    source: row.source,
    documentId: row.documentId,
    visitDate: row.visitDate,
    startTime: hhmm(row.startTime),
    endTime: hhmm(row.endTime),
    serviceType: row.serviceType as Extract<VisitLogListItem, { kind: "RECORD" }>["serviceType"],
    summary: {
      health: row.health as Extract<VisitLogListItem, { kind: "RECORD" }>["summary"]["health"],
      mealStatus: row.mealStatus as Extract<VisitLogListItem, { kind: "RECORD" }>["summary"]["mealStatus"],
      medication: row.medication as Extract<VisitLogListItem, { kind: "RECORD" }>["summary"]["medication"],
      emotion: row.emotion as Extract<VisitLogListItem, { kind: "RECORD" }>["summary"]["emotion"],
    },
    isMine: row.careWorkerId === actor.userId,
    confirmedAt: row.confirmedAt ? row.confirmedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  });

  const toDocumentItem = (row: Awaited<ReturnType<typeof repo.listPendingDocuments>>[number]): VisitLogListItem => ({
    kind: "DOCUMENT",
    documentId: row.id,
    recipient: { id: row.recipientId, name: row.recipientName },
    status: row.status,
    failReason: row.status === "FAILED" ? row.failReason : null,
    createdAt: row.createdAt.toISOString(),
  });

  return {
    /**
     * `GET /visit-logs` — 담당자는 배정된 대상자의 기록, 관리자는 모든 대상자의 기록(읽기 전용). 확인 전이 위, 그 안에서 방문일 최신순.
     * 취소됨은 `status=CANCELLED`로만 나옵니다. 관리자 조회는 감사 로그(`ADMIN_VISIT_LOG_VIEWED`)에 대상자마다 한 줄 남기고, 남기지 못하면 응답하지 않습니다.
     * 읽는 중·추출 실패 문서(`DOCUMENT`)는 맨 위에 올린 시각 최신순으로 옵니다. 문서는 기록 상태가 없어 `status`로 거르면 빠지고,
     * `source=FORM`이면 빠지며, 기간은 올린 날로 잽니다.
     * 문서 줄은 문서 조회(`GET /documents/{documentId}`) 권한을 따라 생활지원사는 자신이 올린 것만, 사회복지사는 배정 대상자의 것을 보고, 관리자에게는 주지 않습니다.
     */
    async list(actor: VisitLogActor, query: VisitLogListQuery, traceId: string): Promise<{ items: VisitLogListItem[]; nextCursor: string | null }> {
      const payload = query.cursor ? decodeCursor(query.cursor, ListCursorPayload) : null;
      const assignedTo = actor.role === "ADMIN" ? undefined : actor.userId;
      const documentCursor = payload && "k" in payload ? payload : null;
      const recordCursor = payload && !("k" in payload) ? payload : null;

      const hasDocumentRows = actor.role !== "ADMIN" && !recordCursor && !query.status && query.source !== "FORM";
      // 한 건을 더 읽어 다음 쪽이 있는지 봅니다(아래 기록도 같습니다).
      const documentRows = hasDocumentRows
        ? await repo.listPendingDocuments(db, {
            assignedTo,
            uploadedBy: actor.role === "CARE_WORKER" ? actor.userId : undefined,
            recipientId: query.recipientId,
            from: query.from,
            to: query.to,
            after: documentCursor ? { createdAtText: documentCursor.c, id: documentCursor.i } : undefined,
            limit: query.limit + 1,
          })
        : [];
      const documentPage = documentRows.slice(0, query.limit);
      const lastDocument = documentPage[documentPage.length - 1];

      // 문서가 이 쪽을 넘치면 기록은 다음에 읽습니다. 딱 채우면 남은 기록이 있는지만 봅니다.
      const room = query.limit - documentPage.length;
      const rows =
        documentRows.length > query.limit
          ? []
          : await repo.listVisitLogs(db, {
              assignedTo,
              status: query.status,
              source: query.source,
              recipientId: query.recipientId,
              from: query.from,
              to: query.to,
              after: recordCursor
                ? { isDraft: recordCursor.d, visitDate: recordCursor.v, createdAtText: recordCursor.c, id: recordCursor.i }
                : undefined,
              limit: room + 1,
            });
      const page = rows.slice(0, room);
      const last = page[page.length - 1];
      let nextCursor: string | null = null;
      if (documentRows.length > query.limit || rows.length > room) {
        if (last) nextCursor = encodeCursor({ d: last.status === "DRAFT", v: last.visitDate, c: last.createdAtText, i: last.id });
        else if (lastDocument) nextCursor = encodeCursor({ k: "DOCUMENT", c: lastDocument.createdAtText, i: lastDocument.id });
      }
      if (actor.role === "ADMIN") {
        const counts = new Map<string, number>();
        for (const row of page) counts.set(row.recipientId, (counts.get(row.recipientId) ?? 0) + 1);
        const targets: Array<string | null> = counts.size > 0 ? [...counts.keys()] : [query.recipientId ?? null];
        await auditOf(db).recordMany(
          targets.map((recipientId) => ({
            action: "ADMIN_VISIT_LOG_VIEWED" as const,
            actor: { type: "USER" as const, id: actor.userId },
            targetId: recipientId,
            result: "SUCCESS" as const,
            detail: { via: "LIST", count: recipientId === null ? 0 : (counts.get(recipientId) ?? 0) },
            traceId,
          })),
        );
      }
      return { items: [...documentPage.map(toDocumentItem), ...page.map((row) => toListItem(actor, row))], nextCursor };
    },

    /** `GET /visit-log-schema` — contracts 정의에서 만든 값을 그대로 냅니다. */
    schema(): VisitLogSchemaResponse {
      return buildVisitLogSchemaResponse(deps.backdateDays);
    },

    /**
     * `POST /visit-logs` — 생활지원사. 배정되지 않은 대상자는 403, 규칙 위반은 400(필드별 사유), 중복이면 409.
     * `created`가 거짓이면 `KEEP_EXISTING`이라 새 기록을 만들지 않았습니다(200).
     */
    async create(actor: VisitLogActor, body: VisitLogCreateRequest, traceId: string): Promise<{ created: boolean; result: VisitLogSaveResponse }> {
      await assertRecipientAccess(db, actor, body.recipientId);
      const input = applyVisitLogDefaults(body);
      const problems = findVisitLogProblems(input);
      if (!isVisitDateInRange(input.visitDate, await repo.todayKst(db), deps.backdateDays)) {
        problems.push({ field: "visitDate", reason: "DATE_OUT_OF_RANGE" });
      }
      throwIfProblems(problems);

      const outcome = await db.transaction(async (tx) => {
        const { existing, applied } = await resolveDuplicate(tx, body.recipientId, input.visitDate, body.duplicateResolution);
        if (existing && applied === "KEEP_EXISTING") {
          return { created: false, row: existing, existing: undefined, applied };
        }
        await assertDateOpen(tx, body.recipientId, input.visitDate, { status: "CONFIRMED", changesConfirmed: true });
        const row = await repo.insertVisitLog(tx, {
          ...(columnsOf(input) as repo.VisitLogInsert),
          recipientId: body.recipientId,
          careWorkerId: actor.userId,
          schemaVersion: VISIT_LOG_SCHEMA_VERSION,
          status: "CONFIRMED",
          source: "FORM",
          visitDate: input.visitDate,
          confirmedAt: new Date(),
        });
        if (existing && applied === "REPLACE") await supersede(tx, existing, row.id);
        await markAddressIfNeeded(tx, body.recipientId, input.addressConfirmed);
        return { created: true, row, existing: applied === "REPLACE" ? existing : undefined, applied };
      });

      const { row } = outcome;
      if (outcome.created) {
        logger.info("안부확인 기록 저장", { traceId, visitLogId: row.id, duplicateResolution: outcome.applied });
        const base = { recipientId: row.recipientId, visitDate: row.visitDate, actorUserId: actor.userId, traceId };
        await notify([
          { kind: "CREATED", visitLogId: row.id, ...base },
          ...(outcome.existing ? [{ kind: "SUPERSEDED" as const, visitLogId: outcome.existing.id, ...base }] : []),
        ]);
      } else {
        logger.info("안부확인 중복: 기존 기록 유지", { traceId, visitLogId: row.id });
      }
      return {
        created: outcome.created,
        result: {
          visitLogId: row.id,
          status: "CONFIRMED",
          confirmedAt: (row.confirmedAt ?? row.createdAt).toISOString(),
          duplicateResolution: outcome.applied,
          supersededVisitLogId: outcome.existing?.id ?? null,
          discardedVisitLogId: null,
        },
      };
    },

    /**
     * `POST /visit-logs/{visitLogId}/sensitive-views` — 관리자만(F-VLOG-08, `AD-063`, 부록 B 112번, 이슈 #154). 사유는 라우터가 검사합니다(빈 값 400).
     * 읽기·감사 로그(`ADMIN_VISIT_LOG_VIEWED`, `detail.via = "SENSITIVE_VIEW"`, 사유 포함)가 한 트랜잭션이고, 커밋한 뒤에만 메모·체온·혈압을 돌려줍니다.
     * 열람 범위는 보안 확인 전입니다(부록 B 16번).
     */
    async sensitiveView(actor: VisitLogActor, visitLogId: string, reason: string, traceId: string): Promise<VisitLogSensitiveView> {
      if (actor.role !== "ADMIN") throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      return db.transaction(async (tx) => {
        const row = await repo.findVisitLog(tx, visitLogId);
        if (!row) throw notFound();
        await assertRecipientAccess(tx, actor, row.recipientId);
        await recordSensitiveView(auditOf(tx), {
          action: "ADMIN_VISIT_LOG_VIEWED",
          actorId: actor.userId,
          targetId: row.recipientId,
          reason,
          items: VISIT_LOG_SENSITIVE_FIELD_NAMES,
          visitLogId: row.id,
          traceId,
        });
        return { visitLogId: row.id, recipientId: row.recipientId, fields: sensitiveFieldsOf(row), isMasked: false as const };
      });
    },

    /**
     * `GET /visit-logs/{visitLogId}` — 배정된 담당자. 없으면 404, 배정되지 않았으면 403.
     * 관리자는 읽기 전용으로 허용 목록의 칸만 받고(메모·체온·혈압 없음) 감사 로그(`ADMIN_VISIT_LOG_VIEWED`)에 남습니다. 남기지 못하면 응답하지 않습니다.
     */
    async detail(actor: VisitLogActor, visitLogId: string, traceId: string): Promise<VisitLogDetail | VisitLogAdminDetail> {
      const row = await loadVisible(actor, visitLogId);
      if (actor.role !== "ADMIN") return toDetail(actor, row);
      await auditOf(db).record({
        action: "ADMIN_VISIT_LOG_VIEWED",
        actor: { type: "USER", id: actor.userId },
        targetId: row.recipientId,
        result: "SUCCESS",
        detail: { via: "DETAIL", visitLogId: row.id },
        traceId,
      });
      return {
        visitLogId: row.id,
        recipientId: row.recipientId,
        careWorkerId: row.careWorkerId,
        status: row.status,
        source: row.source,
        documentId: row.documentId,
        schemaVersion: row.schemaVersion,
        fields: adminFieldsOf(row),
        confirmedAt: row.confirmedAt ? row.confirmedAt.toISOString() : null,
        supersededById: row.supersededById,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
        isMasked: true,
      };
    },

    /**
     * `PATCH /visit-logs/{visitLogId}` — 작성자, 그 날짜 일일 리포트 승인 전. 고친 뒤의 기록 전체를 같은 규칙으로 다시 검사합니다.
     * 확인 전 추출 초안(`DRAFT`)은 형식만 보고 필수 검사는 확인 완료 때 합니다. 확정된 기록의 방문일은 바꾸지 않습니다.
     */
    async update(actor: VisitLogActor, visitLogId: string, body: VisitLogUpdateRequest, traceId: string): Promise<VisitLogDetail> {
      const row = await loadVisible(actor, visitLogId);
      await assertEditable(actor, row);
      const current = fieldsOf(row);
      const isConfirmed = row.status === "CONFIRMED";
      if (isConfirmed && body.visitDate !== undefined && body.visitDate !== current.visitDate) {
        throwIfProblems([{ field: "visitDate", reason: "NOT_EDITABLE" }]);
      }
      const merged = applyVisitLogDefaults({ ...current, ...body });
      if (isConfirmed) throwIfProblems(findVisitLogProblems(merged));

      const changed = FIELD_NAMES.filter((name) => (merged as Record<string, unknown>)[name] !== (current as Record<string, unknown>)[name]);
      if (changed.length === 0) return toDetail(actor, row);

      const updated = await db.transaction(async (tx) => {
        await repo.lockRecipientDate(tx, row.recipientId, row.visitDate);
        await assertDateOpen(tx, row.recipientId, row.visitDate, { status: row.status, changesConfirmed: isConfirmed });
        const done = await repo.updateVisitLogIfStatus(tx, row.id, row.status, columnsOf(Object.fromEntries(changed.map((n) => [n, (merged as Record<string, unknown>)[n]]))));
        if (!done) throw appErrorOf("REPORT_STATUS_CONFLICT", { status: "CHANGED" }, "다른 곳에서 먼저 바뀐 기록입니다. 다시 불러와 주세요.");
        if (isConfirmed && changed.includes("addressConfirmed")) await markAddressIfNeeded(tx, row.recipientId, merged.addressConfirmed);
        await auditOf(tx).record({
          action: "VISIT_LOG_EDITED",
          actor: { type: "USER", id: actor.userId },
          targetId: row.recipientId,
          result: "SUCCESS",
          detail: { visitLogId: row.id, status: row.status, changedFields: changed },
          traceId,
        });
        return done;
      });
      logger.info("안부확인 기록 수정", { traceId, visitLogId: row.id, changedCount: changed.length });
      if (isConfirmed) {
        await notify([{ kind: "UPDATED", visitLogId: row.id, recipientId: row.recipientId, visitDate: updated.visitDate, actorUserId: actor.userId, traceId }]);
      }
      return toDetail(actor, updated);
    },

    /** `POST /visit-logs/{visitLogId}/cancellation` — 작성자, 그 날짜 일일 리포트 승인 전. `CANCELLED`로 남기고 지우지 않습니다. */
    async cancel(actor: VisitLogActor, visitLogId: string, traceId: string): Promise<VisitLogCancellationResponse> {
      const row = await loadVisible(actor, visitLogId);
      await assertEditable(actor, row);
      await db.transaction(async (tx) => {
        await repo.lockRecipientDate(tx, row.recipientId, row.visitDate);
        await assertDateOpen(tx, row.recipientId, row.visitDate, { status: row.status, changesConfirmed: row.status === "CONFIRMED" });
        const done = await repo.updateVisitLogIfStatus(tx, row.id, row.status, { status: "CANCELLED" });
        if (!done) throw appErrorOf("REPORT_STATUS_CONFLICT", { status: "CHANGED" }, "다른 곳에서 먼저 바뀐 기록입니다. 다시 불러와 주세요.");
        await auditOf(tx).record({
          action: "VISIT_LOG_CANCELLED",
          actor: { type: "USER", id: actor.userId },
          targetId: row.recipientId,
          result: "SUCCESS",
          detail: { visitLogId: row.id, status: row.status },
          traceId,
        });
      });
      logger.info("안부확인 기록 취소", { traceId, visitLogId: row.id, fromStatus: row.status });
      if (row.status === "CONFIRMED") {
        await notify([{ kind: "CANCELLED", visitLogId: row.id, recipientId: row.recipientId, visitDate: row.visitDate, actorUserId: actor.userId, traceId }]);
      }
      return { visitLogId: row.id, status: "CANCELLED" };
    },
  };
}

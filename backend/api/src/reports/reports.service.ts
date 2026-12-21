import {
  idempotencyKey,
  DailyReportContent,
  IncidentReportContent,
  ReportAnomalyReason,
  type AdminReportDetail,
  type ErrorCode,
  type ReportApprovalResponse,
  type ReportBulkApprovalResponse,
  type ReportEditRequest,
  type ReportPreviewAudience,
  type ReportPreviewResponse,
  type ReportRevisionsResponse,
  type ReportDetail,
  type ReportListItem,
  type ReportListQuery,
  type ReportRegenerationRequest,
  type ReportRegenerationResponse,
  type ReportRejectionResponse,
  type ReportSensitiveView,
  REPORT_SENSITIVE_SECTIONS,
  ReportMissingItem,
  type Role,
} from "@ai-care/contracts";
import { AppError, appErrorOf, createAuditLog, decodeCursor, encodeCursor, includeTestRecords, notFound, type Logger } from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import { createEnvelope, requestGeneralNotification, type Outbox } from "@ai-care/shared/queue";
import { needsIncidentReport } from "@ai-care/shared/escalation";
import { decideIncidentHandling, enqueueReportIndex, findIncidentSupplementUser, toAgencyDailyCopy, toAgencyIncidentCopy, toGuardianDailyCopy, toGuardianIncidentCopy } from "@ai-care/shared/reports";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { assertRecipientAccess } from "../auth/assignment.js";
import { requireAdminAgencyId } from "../incidents/incidents.repository.js";
import { createTimelineService } from "../incidents/timeline.service.js";
import { recordSensitiveView } from "../audit-logs/sensitive-view.js";
import { adminContentOf, sensitiveSectionsOf } from "./reports.admin.js";
import { applyReportEdits } from "./reports.edit.js";
import { lockRecipientDate } from "../visit-logs/visit-logs.repository.js";
import * as repo from "./reports.repository.js";

// 보고서 목록·상세·승인 (명세 04 F-RPT-04·05, 이슈 #141 중간발표 범위). 역할은 라우터가, 배정 확인은 이 서비스가 합니다.
//
// 승인은 한 트랜잭션에 보고서 행 잠금(`FOR UPDATE`) → 배정·상태·사건 보고서의 결과 분류와 미리 보기 확인 → 조건부 업데이트(`PENDING_REVIEW` → `APPROVED`)
// → 전달 작업(`REPORT_DELIVER`) 아웃박스 → 감사 로그(`REPORT_APPROVED`)를 합니다. 하나라도 실패하면 모두 되돌아가 "승인만 되고 전달이 빠지는" 경우가 없습니다.
// 같은 보고서를 동시에 승인하면 행 잠금 때문에 한 요청만 이기고 나머지는 409 `REPORT_STATUS_CONFLICT`입니다.
// 감사 로그 `detail`·로그에는 대상자 이름·본문을 넣지 않습니다.

export interface ReportsDeps {
  db: NodePgDatabase<typeof schema>;
  outbox: Outbox;
  logger: Logger;
}

export interface ReportActor {
  userId: string;
  role: Role;
}

const CursorPayload = z.object({ a: z.boolean(), c: z.string().min(1), i: z.uuid() });

/** `anomaly_reasons`(JSON)에서 형식에 맞는 줄만 꺼냅니다. 맞지 않는 줄은 버리고 개수만 로그에 남깁니다. */
function anomalyReasonsOf(value: unknown, logger: Logger, reportId: string): ReportAnomalyReason[] {
  const items = Array.isArray(value) ? value : [];
  const reasons: ReportAnomalyReason[] = [];
  for (const item of items) {
    const parsed = ReportAnomalyReason.safeParse(item);
    if (parsed.success) reasons.push(parsed.data);
  }
  if (reasons.length !== items.length) {
    logger.warn("이상 소견 사유 일부가 형식에 맞지 않아 뺌", { reportId, dropped: items.length - reasons.length });
  }
  return reasons;
}

export function createReportsService(deps: ReportsDeps) {
  const { db, outbox, logger } = deps;
  const audit = createAuditLog({ store: createAuditStore(db) });

  // 반환 타입을 적지 않습니다. `ReportListItem`으로 적으면 목록용 `rejection` 모양이 상세 응답의 `rejection`과 겹쳐 타입이 맞지 않습니다.
  const toListItem = (row: repo.ReportListRow) => ({
    id: row.id,
    type: row.type,
    status: row.status,
    reportDate: row.reportDate,
    incidentId: row.incidentId,
    recipient: { id: row.recipientId, name: row.recipientName },
    isTest: row.isTest,
    hasAnomaly: row.hasAnomaly,
    isAiGenerationFailed: row.aiStatus === "FAILED",
    isInputChanged: row.isInputChanged,
    createdAt: row.createdAt.toISOString(),
    approvedAt: row.approvedAt ? row.approvedAt.toISOString() : null,
  });

  const timeline = createTimelineService({ db });

  /** 저장한 누락 항목. 정리 전이거나 AI 정리에 실패했으면 `null` */
  const missingItemsOf = (value: unknown): ReportMissingItem[] | null => {
    const parsed = z.array(ReportMissingItem).safeParse(value);
    return parsed.success ? parsed.data : null;
  };

  /** 반려 정보. 반려 상태이거나 반려 뒤 다시 만드는 중일 때만 싣습니다. */
  const rejectionOf = async (row: repo.ReportDetailRow): Promise<ReportDetail["rejection"]> => {
    if ((row.status !== "REJECTED" && row.status !== "GENERATING") || !row.rejectedAt || !row.rejectionReason) return undefined;
    const missingItems = missingItemsOf(row.rejectionMissingItems);
    return {
      reason: row.rejectionReason,
      rejectedAt: row.rejectedAt.toISOString(),
      rejectedByName: (row.reviewedBy ? await repo.findUserName(db, row.reviewedBy) : null) ?? "",
      missingItemCount: missingItems?.length ?? null,
      missingItems,
    };
  };

  /** 관리자에게 기관이 있으면 다른 기관의 보고서는 없는 것과 같이 404입니다. */
  const loadForRead = async (actor: ReportActor, reportId: string): Promise<repo.ReportDetailRow> => {
    const row = await repo.findReport(db, reportId);
    if (!row) throw notFound();
    await assertRecipientAccess(db, actor, row.recipientId);
    if (actor.role === "ADMIN") {
      const agencyId = await requireAdminAgencyId(db, actor.userId);
      if (agencyId !== null && agencyId !== (await repo.findRecipientAgencyId(db, row.recipientId))) throw notFound();
    }
    return row;
  };

  const recordView = (actor: ReportActor, row: repo.ReportDetailRow, traceId: string, extra: Record<string, string> = {}) =>
    audit.record({
      action: actor.role === "ADMIN" ? "ADMIN_REPORT_VIEWED" : "REPORT_VIEWED",
      actor: { type: "USER", id: actor.userId },
      targetId: row.id,
      result: "SUCCESS",
      detail: { reportType: row.type, status: row.status, ...extra },
      traceId,
    });

  const detailOf = async (actor: ReportActor, row: repo.ReportDetailRow): Promise<ReportDetail> => ({
    ...toListItem({ ...row, createdAtText: "" }),
    rejection: await rejectionOf(row),
    revision: row.revision,
    version: row.version,
    content: (row.content ?? null) as ReportDetail["content"],
    anomalyReasons: anomalyReasonsOf(row.anomalyReasons, logger, row.id),
    modelName: row.modelName,
    evidence: {
      visitLogs: row.type === "DAILY" && row.reportDate ? await repo.listEvidenceVisitLogs(db, row.recipientId, row.reportDate) : [],
      timeline: row.type === "INCIDENT" && row.incidentId ? await timeline.get(actor, row.incidentId) : [],
    },
  });

  /** 승인 한 건. `isBulk`면 일일 리포트이고 이상 소견이 없어야 합니다. */
  const approveOne = async (actor: ReportActor, reportId: string, traceId: string, isBulk: boolean): Promise<ReportApprovalResponse> => {
    if (actor.role !== "SOCIAL_WORKER") {
      throw appErrorOf("AUTH_ROLE_FORBIDDEN");
    }
    return outbox.transaction(async (ctx) => {
      const { tx } = ctx;
      // 일일 리포트는 안부확인 저장·수정·취소와 같은 (대상자, 날짜) 잠금을 먼저 잡습니다(#895).
      // 그래서 승인과 그 날짜 기록 변경은 한쪽이 끝난 뒤에 다른 쪽이 진행하고, 승인 뒤의 변경은 409가 됩니다.
      // 잠금 순서는 언제나 (대상자, 날짜) → 보고서 행입니다. 기록 변경 쪽도 (대상자, 날짜)를 먼저 잡고 보고서 행을 고칩니다.
      const key = await repo.findReportKey(tx, reportId);
      if (key?.type === "DAILY" && key.reportDate) {
        await lockRecipientDate(tx, key.recipientId, key.reportDate);
      }
      const report = await repo.lockReport(tx, reportId);
      if (!report) {
        throw notFound();
      }
      await assertRecipientAccess(tx, actor, report.recipientId);
      if (report.status !== "PENDING_REVIEW" || (isBulk && report.type !== "DAILY")) {
        throw appErrorOf("REPORT_STATUS_CONFLICT", { status: report.status });
      }
      if (isBulk && report.hasAnomaly) {
        throw appErrorOf("REPORT_HAS_ANOMALY");
      }
      // "입력이 바뀜"이 켜져 있으면 이 판은 바뀌기 전 기록으로 만든 것이라 승인하지 않습니다. 다시 생성하면 꺼집니다(F-VLOG-02 8번, #972).
      // 기록 변경도 같은 (대상자, 날짜) 잠금 안에서 표시를 켜므로, 잠금을 잡은 뒤의 이 값이 승인 시점의 기록과 맞습니다.
      if (report.isInputChanged) {
        throw appErrorOf("REPORT_INPUT_CHANGED");
      }
      if (report.type === "INCIDENT") {
        const outcome = report.incidentId === null ? null : await repo.findIncidentOutcome(tx, report.incidentId);
        if (outcome === null) {
          throw appErrorOf("REPORT_OUTCOME_REQUIRED");
        }
        if (!report.isAgencyPreviewChecked || !report.isGuardianPreviewChecked) {
          throw appErrorOf("REPORT_PREVIEW_REQUIRED");
        }
      }

      const approved = await repo.approveReport(tx, { reportId: report.id, reviewerId: actor.userId });
      if (!approved) {
        // 행을 잠근 뒤라 보통 일어나지 않습니다. 일어나면 아웃박스·감사 로그도 만들지 않고 지금 상태를 알립니다.
        throw appErrorOf("REPORT_STATUS_CONFLICT", { status: report.status });
      }
      await ctx.enqueue({
        queue: "REPORT",
        message: createEnvelope({
          type: "REPORT_DELIVER",
          idempotencyKey: idempotencyKey.reportDeliver(report.id, 1),
          traceId,
          incidentId: report.incidentId,
          payload: { reportId: report.id },
        }),
      });
      await enqueueReportIndex(ctx, { reportId: report.id, revision: report.revision, audience: "INTERNAL", guardianUserId: null, traceId });
      await createAuditLog({ store: createAuditStore(tx) }).record({
        action: "REPORT_APPROVED",
        actor: { type: "USER", id: actor.userId },
        targetId: report.id,
        result: "SUCCESS",
        detail: { reportType: report.type, hasAnomaly: report.hasAnomaly, revision: report.revision },
        traceId,
      });
      return { id: report.id, status: "APPROVED" as const, approvedAt: approved.approvedAt.toISOString(), approvedBy: actor.userId };
    });
  };

  return {
    /** `GET /reports` — 담당자는 배정된 대상자, 관리자는 (기관이 있으면 그 기관의) 보고서. 이상 소견 → 만든 시각 최신 순. */
    async list(actor: ReportActor, query: ReportListQuery, traceId: string): Promise<{ items: ReportListItem[]; nextCursor: string | null; generatingCount: number }> {
      const payload = query.cursor ? decodeCursor(query.cursor, CursorPayload) : null;
      const scope = {
        assignedUserId: actor.role === "ADMIN" ? null : actor.userId,
        agencyId: actor.role === "ADMIN" ? await requireAdminAgencyId(db, actor.userId) : null,
        type: query.type,
        date: query.date,
        recipientId: query.recipientId,
        excludeTest: !includeTestRecords(query.isTest, "list"),
      };
      // 생활지원사는 보완 요청 목록만 읽습니다.
      if (actor.role === "CARE_WORKER" && !query.supplement) throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      // 한 건을 더 읽어 다음 쪽이 있는지 봅니다.
      const rows = await repo.listReports(db, {
        ...scope,
        status: query.status,
        supplement: query.supplement,
        supplementFor: actor.role === "CARE_WORKER" ? actor.userId : undefined,
        supplementActorId: actor.role === "ADMIN" ? undefined : actor.userId,
        after: payload ? { hasAnomaly: payload.a, createdAtText: payload.c, id: payload.i } : undefined,
        limit: query.limit + 1,
      });
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      const nextCursor = rows.length > query.limit && last ? encodeCursor({ a: last.hasAnomaly, c: last.createdAtText, i: last.id }) : null;
      // 관리자의 목록 열람도 남깁니다(F-OPS-05 "보고서"). 남기지 못하면 응답하지 않습니다.
      if (actor.role === "ADMIN") {
        await audit.recordMany(
          (page.length > 0 ? page.map((row) => row.id) : [null]).map((targetId) => ({
            action: "ADMIN_REPORT_VIEWED" as const,
            actor: { type: "USER" as const, id: actor.userId },
            targetId,
            result: "SUCCESS" as const,
            detail: { via: "LIST" },
            traceId,
          })),
        );
      }
      const items = query.supplement
        ? page.map((row) => ({
            ...toListItem(row),
            ...(row.rejectedAt ? { rejection: { rejectedAt: row.rejectedAt.toISOString(), missingItemCount: missingItemsOf(row.rejectionMissingItems)?.length ?? null } } : {}),
          }))
        : page.map(toListItem);
      return { items, nextCursor, generatingCount: await repo.countGenerating(db, scope) };
    },

    /**
     * `GET /reports/{reportId}` — 배정된 담당자와 관리자. 없는 보고서는 404, 배정되지 않았으면 403 `RECIPIENT_NOT_ASSIGNED`.
     * 관리자는 허용 목록의 값만 받습니다. 열람은 감사 로그에 남기고, 남기지 못하면 응답하지 않습니다.
     */
    async detail(actor: ReportActor, reportId: string, traceId: string): Promise<ReportDetail | AdminReportDetail> {
      const row = await loadForRead(actor, reportId);
      await recordView(actor, row, traceId);
      if (actor.role === "ADMIN") {
        return {
          ...toListItem({ ...row, createdAtText: "" }),
          revision: row.revision,
          version: row.version,
          modelName: row.modelName,
          anomalyCodes: anomalyReasonsOf(row.anomalyReasons, logger, row.id).map((reason) => reason.code),
          content: adminContentOf(row.type, row.content),
        };
      }
      return detailOf(actor, row);
    },

    /**
     * `POST /reports/{reportId}/sensitive-views` — 관리자만(F-RPT-04, `AD-063`, 부록 B 112번, 이슈 #154). 사유는 라우터가 검사합니다(빈 값 400).
     * 읽기·감사 로그(`ADMIN_REPORT_VIEWED`, `detail.via = "SENSITIVE_VIEW"`, 사유 포함)가 한 트랜잭션이고, 커밋한 뒤에만 가리지 않은 구성을 돌려줍니다.
     * 펼치는 구성은 `REPORT_SENSITIVE_SECTIONS` 허용 목록입니다. 열람 범위는 보안 확인 전입니다(부록 B 16번).
     */
    async sensitiveView(actor: ReportActor, reportId: string, reason: string, traceId: string): Promise<ReportSensitiveView> {
      if (actor.role !== "ADMIN") throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      return db.transaction(async (tx) => {
        const row = await repo.findReport(tx, reportId);
        if (!row) throw notFound();
        await assertRecipientAccess(tx, actor, row.recipientId);
        const agencyId = await requireAdminAgencyId(tx, actor.userId);
        if (agencyId !== null && agencyId !== (await repo.findRecipientAgencyId(tx, row.recipientId))) throw notFound();
        await recordSensitiveView(createAuditLog({ store: createAuditStore(tx) }), {
          action: "ADMIN_REPORT_VIEWED",
          actorId: actor.userId,
          targetId: row.id,
          reason,
          items: REPORT_SENSITIVE_SECTIONS[row.type],
          traceId,
        });
        return { reportId: row.id, type: row.type, revision: row.revision, sections: sensitiveSectionsOf(row.type, row.content), isMasked: false } as ReportSensitiveView;
      });
    },

    /**
     * `PATCH /reports/{reportId}` — 배정된 사회복지사. `PENDING_REVIEW`에서만, 읽은 `version`이 그대로일 때만 저장합니다.
     * 본문·수정 내역·감사 로그가 한 트랜잭션이고, 미리 보기 확인 표시는 둘 다 되돌립니다(부록 B 225번).
     */
    async edit(actor: ReportActor, reportId: string, request: ReportEditRequest, traceId: string): Promise<ReportDetail> {
      await db.transaction(async (tx) => {
        const report = await repo.lockReport(tx, reportId);
        if (!report) throw notFound();
        await assertRecipientAccess(tx, actor, report.recipientId);
        if (report.status !== "PENDING_REVIEW") throw appErrorOf("REPORT_STATUS_CONFLICT", { status: report.status });
        if (report.version !== request.version) throw appErrorOf("REPORT_VERSION_CONFLICT", { version: report.version });
        const { content, edits } = applyReportEdits(report.type, report.content, request.changes);
        if (edits.length === 0) return;
        if (!(await repo.updateContent(tx, { reportId, version: report.version, content }))) {
          throw appErrorOf("REPORT_VERSION_CONFLICT", { version: report.version });
        }
        await repo.insertEditRevision(tx, {
          reportId,
          revision: report.revision,
          content,
          aiDraft: await repo.findAiDraft(tx, reportId, report.revision),
          edits,
          createdBy: actor.userId,
        });
        await createAuditLog({ store: createAuditStore(tx) }).record({
          action: "REPORT_EDITED",
          actor: { type: "USER", id: actor.userId },
          targetId: reportId,
          result: "SUCCESS",
          detail: { reportType: report.type, revision: report.revision, changeCount: edits.length },
          traceId,
        });
      });
      const row = await repo.findReport(db, reportId);
      if (!row) throw notFound();
      return detailOf(actor, row);
    },

    /**
     * `POST /reports/{reportId}/rejection` — 배정된 사회복지사, 검토 대기인 보고서만. 사유가 없으면 422 `REJECTION_REASON_REQUIRED`.
     * - 일일 리포트: 상태 변경·반려 이력·누락 항목 정리 작업·감사 로그가 한 트랜잭션입니다(#156).
     * - 사건 보고서(`P1`, G-96, #178): 누락 항목 정리를 돌리지 않고, 같은 트랜잭션에서 조치한 담당자에게 `REPORT_REJECTED`를 보냅니다(04 F-RPT-06 끝).
     *   조치한 담당자(쓸 수 있는 계정)가 없으면 보완할 사람이 없어 409 `REPORT_STATUS_CONFLICT`입니다(사회복지사가 직접 고쳐 승인). `[제안]`
     */
    async reject(actor: ReportActor, reportId: string, rawReason: string | undefined, traceId: string): Promise<ReportRejectionResponse> {
      return outbox.transaction(async (ctx) => {
        const { tx } = ctx;
        const report = await repo.lockReport(tx, reportId);
        if (!report) throw notFound();
        await assertRecipientAccess(tx, actor, report.recipientId);
        const reason = rawReason?.trim() ?? "";
        if (reason === "") throw appErrorOf("REJECTION_REASON_REQUIRED");
        if (report.status !== "PENDING_REVIEW") throw appErrorOf("REPORT_STATUS_CONFLICT", { status: report.status });
        const supplementUserId = report.type === "INCIDENT" && report.incidentId ? await findIncidentSupplementUser(tx, report.incidentId) : null;
        if (report.type === "INCIDENT" && !supplementUserId) throw appErrorOf("REPORT_STATUS_CONFLICT", { status: report.status });
        const rejected = await repo.rejectReport(tx, { reportId, reviewerId: actor.userId, reason });
        if (!rejected) throw appErrorOf("REPORT_STATUS_CONFLICT", { status: report.status });
        await repo.insertRejectionRevision(tx, { reportId, revision: report.revision, content: report.content, reason, createdBy: actor.userId });
        if (supplementUserId) {
          await requestGeneralNotification(ctx, { userId: supplementUserId, type: "REPORT_REJECTED", reference: { kind: "report", id: reportId }, traceId });
        } else await ctx.enqueue({
          queue: "REPORT",
          message: createEnvelope({
            type: "REPORT_REJECTION_ANALYZE",
            idempotencyKey: idempotencyKey.reportRejectionAnalyze(reportId, report.revision),
            traceId,
            incidentId: null,
            payload: { reportId, revision: report.revision },
          }),
        });
        // 사유 원문은 감사 로그에 넣지 않습니다.
        await createAuditLog({ store: createAuditStore(tx) }).record({
          action: "REPORT_REJECTED",
          actor: { type: "USER", id: actor.userId },
          targetId: reportId,
          result: "SUCCESS",
          detail: { reportType: report.type, revision: report.revision },
          traceId,
        });
        return { id: reportId, status: "REJECTED" as const, rejectedAt: rejected.rejectedAt.toISOString() };
      });
    },

    /**
     * `POST /reports/{reportId}/regeneration` — 두 가지입니다.
     * - 보완 완료(F-RPT-06 5번): 배정된 생활지원사·사회복지사가 `REJECTED`인 일일 리포트를 `GENERATING`으로 돌립니다.
     *   반려된 사건 보고서(`P1`, #178)는 조치한 담당자만(아니면 403 `AUTH_ROLE_FORBIDDEN`) 돌리고, 본문의 `supplement`(담당자 입력 칸)를
     *   `reports.supplement`에 저장해 새 판의 `content.accident`에 넣게 합니다. 큐 메시지에는 ID만 싣습니다(규약 6-1).
     *   `supplement`를 반려된 사건 보고서가 아닌 요청에 실으면 400 `VALIDATION_FAILED`입니다.
     * - 다시 생성(F-RPT-10, #188): 배정된 사회복지사가 `PENDING_REVIEW`인 일일 리포트·사건 보고서를 `GENERATING`으로 돌립니다(1장 4-3).
     *   지금 본문(고친 내용 포함)은 `report_revisions`에 `REGENERATED` 판으로 남기고 새 판에는 가져가지 않습니다. 생활지원사는 403 `AUTH_ROLE_FORBIDDEN`입니다.
     * 어느 쪽이든 판을 올리고 새 판의 `REPORT_GENERATE`를 같은 트랜잭션에 넣습니다(판이 키에 들어가 중복 방지 키가 달라짐). 두 번 눌러도 두 번째는 409입니다.
     */
    async regenerate(actor: ReportActor, reportId: string, body: ReportRegenerationRequest | null | undefined, traceId: string): Promise<ReportRegenerationResponse> {
      const supplement = body?.supplement;
      return outbox.transaction(async (ctx) => {
        const { tx } = ctx;
        const report = await repo.lockReport(tx, reportId);
        if (!report) throw notFound();
        await assertRecipientAccess(tx, actor, report.recipientId);
        const conflict = () => appErrorOf("REPORT_STATUS_CONFLICT", { status: report.status });
        const isRedo = report.status === "PENDING_REVIEW";
        const isIncidentSupplement = report.type === "INCIDENT" && report.status === "REJECTED";
        // 이미 다시 만드는 중이면(두 번 누름) 다른 요청과 같이 409입니다.
        if (supplement && !isIncidentSupplement) {
          throw report.status === "GENERATING" ? conflict() : appErrorOf("VALIDATION_FAILED", { fields: [{ field: "supplement", reason: "NOT_INCIDENT_SUPPLEMENT" }] });
        }
        if (isIncidentSupplement) {
          // 조치한 담당자만 보완합니다. 그 사이 사건이 다시 열렸거나 오탐으로 바뀌었으면 생성 처리기가 만들지 않으므로 막습니다.
          const supplementUserId = report.incidentId ? await findIncidentSupplementUser(tx, report.incidentId) : null;
          if (supplementUserId !== actor.userId) throw appErrorOf("AUTH_ROLE_FORBIDDEN");
          const incident = report.incidentId ? await repo.findIncidentForReport(tx, report.incidentId) : undefined;
          if (!incident || !needsIncidentReport(incident)) throw conflict();
        } else if (isRedo) {
          if (actor.role !== "SOCIAL_WORKER") throw appErrorOf("AUTH_ROLE_FORBIDDEN");
          if (report.content === null) throw conflict();
          // 보고서가 나온 뒤 사건이 다시 열렸거나 오탐으로 바뀌었으면 생성 처리기가 만들지 않아 `GENERATING`에 멈춥니다. 그 전에 막습니다.
          if (report.type === "INCIDENT") {
            const incident = report.incidentId ? await repo.findIncidentForReport(tx, report.incidentId) : undefined;
            if (!incident || !needsIncidentReport(incident)) throw conflict();
          }
        } else if (report.type !== "DAILY" || report.status !== "REJECTED") {
          throw conflict();
        }
        const date = report.reportDate;
        const incidentId = report.incidentId;
        if (report.type === "DAILY" ? !date : !incidentId) throw conflict();
        if (isRedo) await repo.insertRegenerationRevision(tx, { reportId, revision: report.revision, content: report.content, createdBy: actor.userId });
        const restarted = await repo.restartGeneration(tx, reportId, isRedo ? "PENDING_REVIEW" : "REJECTED", supplement);
        if (!restarted) throw conflict();
        const { revision } = restarted;
        await ctx.enqueue({
          queue: "REPORT",
          message: createEnvelope(
            report.type === "DAILY"
              ? {
                  type: "REPORT_GENERATE",
                  idempotencyKey: idempotencyKey.reportGenerateDaily(report.recipientId, date!, revision),
                  traceId,
                  incidentId: null,
                  payload: { reportType: "DAILY", recipientId: report.recipientId, date: date!, revision },
                }
              : {
                  type: "REPORT_GENERATE",
                  idempotencyKey: idempotencyKey.reportGenerateIncident(incidentId!, revision),
                  traceId,
                  incidentId,
                  payload: { reportType: "INCIDENT", incidentId: incidentId!, revision },
                },
          ),
        });
        logger.info(isRedo ? "보고서 다시 생성 요청" : "보고서 보완 완료, 다시 생성 요청", { traceId, reportId, revision });
        return { id: reportId, status: "GENERATING" as const, revision };
      });
    },

    /** `GET /reports/{reportId}/revisions` — 판과 수정 내역(최신 먼저). */
    async revisions(actor: ReportActor, reportId: string, traceId: string): Promise<ReportRevisionsResponse> {
      const row = await loadForRead(actor, reportId);
      await recordView(actor, row, traceId, { view: "REVISIONS" });
      const rows = await repo.listRevisions(db, reportId);
      return {
        items: rows.map((entry) => ({
          id: entry.id,
          revision: entry.revision,
          reason: entry.reason,
          edits: Array.isArray(entry.edits) ? (entry.edits as ReportRevisionsResponse["items"][number]["edits"]) : [],
          createdBy: entry.createdBy && entry.createdByName ? { id: entry.createdBy, name: entry.createdByName } : null,
          createdAt: entry.createdAt.toISOString(),
        })),
      };
    },

    /**
     * `GET /reports/{reportId}/previews` — 전달본과 받는 곳. 사건 보고서는 부른 `audience`의 확인 표시를 참으로 합니다(부록 B 225번).
     * 보고서 행을 잠그고 읽어, 읽은 본문과 확인 표시 사이에 수정이 끼어들지 않게 합니다.
     */
    async preview(actor: ReportActor, reportId: string, audience: ReportPreviewAudience, traceId: string): Promise<ReportPreviewResponse> {
      const found = await loadForRead(actor, reportId);
      await recordView(actor, found, traceId, { view: `PREVIEW_${audience}` });
      return db.transaction(async (tx) => {
        const report = await repo.lockReport(tx, reportId);
        if (!report) throw notFound();
        const { agency, guardianCount } = await repo.findDeliveryTargets(tx, report.recipientId);
        const parsed = (report.type === "DAILY" ? DailyReportContent : IncidentReportContent).safeParse(report.content);
        // 생성 중이거나 본문이 다 채워지지 않은 보고서는 전달본을 만들 수 없습니다.
        if (!parsed.success || !agency) throw appErrorOf("REPORT_STATUS_CONFLICT", { status: report.status });
        const pickedAgency = { name: agency.name, phone: agency.phone };
        let copy: unknown;
        let omitted: string[] = [];
        if (audience === "GUARDIAN") {
          let result: { copy: unknown; omitted: string[] };
          if (report.type === "DAILY") {
            result = toGuardianDailyCopy(parsed.data as DailyReportContent, { date: report.reportDate ?? "", recipientName: found.recipientName }, pickedAgency);
          } else {
            const source = report.incidentId ? await repo.findHandlingSource(tx, report.incidentId) : null;
            result = toGuardianIncidentCopy(parsed.data as IncidentReportContent, pickedAgency, source ? decideIncidentHandling(source) : null);
          }
          ({ copy, omitted } = result);
        } else if (report.type === "DAILY") {
          // 승인 전에는 승인자·승인 시각이 없으므로 검토 기록을 비웁니다.
          const approver = report.reviewedBy && report.approvedAt ? await repo.findUserName(tx, report.reviewedBy) : null;
          const review = approver && report.approvedAt ? { approvedByName: approver, approvedAt: report.approvedAt.toISOString() } : null;
          copy = { ...toAgencyDailyCopy(parsed.data as DailyReportContent, review ?? { approvedByName: "", approvedAt: "" }), review };
        } else {
          copy = toAgencyIncidentCopy(parsed.data as IncidentReportContent);
        }
        if (report.type === "INCIDENT") await repo.markPreviewChecked(tx, report.id, audience);
        return {
          audience,
          type: report.type,
          copy: copy as Record<string, unknown>,
          omitted,
          recipients: { agencyEmail: agency.email, guardianCount },
        };
      });
    },

    /**
     * `POST /reports/{reportId}/approval` — 배정된 사회복지사만(관리자·생활지원사·보호자는 라우터가 403 `AUTH_ROLE_FORBIDDEN`).
     * - 404: 없는 보고서. 403 `RECIPIENT_NOT_ASSIGNED`: 배정되지 않은 사회복지사.
     * - 409 `REPORT_STATUS_CONFLICT`(`details.status`): `PENDING_REVIEW`가 아님(이미 승인됨 포함).
     * - 409 `REPORT_OUTCOME_REQUIRED`: 결과 분류가 없는 사건 보고서. 409 `REPORT_PREVIEW_REQUIRED`: 기관용·보호자용 미리 보기를 둘 다 확인하지 않은 사건 보고서.
     * - 409 `REPORT_INPUT_CHANGED`: "입력이 바뀜"이 켜진 일일 리포트. 다시 생성한 판만 승인합니다(일괄 승인도 그 건만 거부, #972).
     */
    approve(actor: ReportActor, reportId: string, traceId: string): Promise<ReportApprovalResponse> {
      return approveOne(actor, reportId, traceId, false);
    },

    /** `POST /report-approvals` — 건마다 따로 트랜잭션·감사 로그. 거부된 건은 결과에 오류를 담고 나머지는 계속합니다(명세 06장 3-8). */
    async approveBulk(actor: ReportActor, reportIds: string[], traceId: string): Promise<ReportBulkApprovalResponse> {
      const results: ReportBulkApprovalResponse["results"] = [];
      for (const reportId of reportIds) {
        try {
          await approveOne(actor, reportId, traceId, true);
          results.push({ reportId, status: "APPROVED" });
        } catch (error) {
          if (!(error instanceof AppError)) throw error;
          results.push({ reportId, error: { code: error.code as ErrorCode, message: error.message } });
        }
      }
      return { results };
    },
  };
}

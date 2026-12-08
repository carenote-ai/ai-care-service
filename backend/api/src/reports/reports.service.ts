import {
  idempotencyKey,
  ReportAnomalyReason,
  type ReportApprovalResponse,
  type ReportDetail,
  type ReportListItem,
  type ReportListQuery,
  type Role,
} from "@ai-care/contracts";
import { appErrorOf, createAuditLog, decodeCursor, encodeCursor, includeTestRecords, notFound, type Logger } from "@ai-care/shared";
import { createAuditStore, type schema } from "@ai-care/shared/db";
import { createEnvelope, type Outbox } from "@ai-care/shared/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { assertRecipientAccess } from "../auth/assignment.js";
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

  const toListItem = (row: repo.ReportListRow): ReportListItem => ({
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

  return {
    /** `GET /reports` — 배정된 대상자의 보고서만. 이상 소견 → 만든 시각 최신 순. */
    async list(actor: ReportActor, query: ReportListQuery): Promise<{ items: ReportListItem[]; nextCursor: string | null }> {
      const payload = query.cursor ? decodeCursor(query.cursor, CursorPayload) : null;
      // 한 건을 더 읽어 다음 쪽이 있는지 봅니다.
      const rows = await repo.listReports(db, {
        userId: actor.userId,
        status: query.status,
        type: query.type,
        recipientId: query.recipientId,
        excludeTest: !includeTestRecords(query.isTest, "list"),
        after: payload ? { hasAnomaly: payload.a, createdAtText: payload.c, id: payload.i } : undefined,
        limit: query.limit + 1,
      });
      const page = rows.slice(0, query.limit);
      const last = page[page.length - 1];
      const nextCursor = rows.length > query.limit && last ? encodeCursor({ a: last.hasAnomaly, c: last.createdAtText, i: last.id }) : null;
      return { items: page.map(toListItem), nextCursor };
    },

    /**
     * `GET /reports/{reportId}` — 배정된 담당자(사회복지사·생활지원사). 없는 보고서는 404, 배정되지 않았으면 403 `RECIPIENT_NOT_ASSIGNED`.
     * 열람은 감사 로그(`REPORT_VIEWED`)에 남깁니다. 남기지 못하면 응답하지 않습니다.
     */
    async detail(actor: ReportActor, reportId: string, traceId: string): Promise<ReportDetail> {
      const row = await repo.findReport(db, reportId);
      if (!row) {
        throw notFound();
      }
      await assertRecipientAccess(db, actor, row.recipientId);
      await audit.record({
        action: "REPORT_VIEWED",
        actor: { type: "USER", id: actor.userId },
        targetId: row.id,
        result: "SUCCESS",
        detail: { reportType: row.type, status: row.status },
        traceId,
      });
      return {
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
        revision: row.revision,
        version: row.version,
        content: (row.content ?? null) as ReportDetail["content"],
        anomalyReasons: anomalyReasonsOf(row.anomalyReasons, logger, row.id),
        modelName: row.modelName,
      };
    },

    /**
     * `POST /reports/{reportId}/approval` — 배정된 사회복지사만(관리자·생활지원사·보호자는 라우터가 403 `AUTH_ROLE_FORBIDDEN`).
     * - 404: 없는 보고서. 403 `RECIPIENT_NOT_ASSIGNED`: 배정되지 않은 사회복지사.
     * - 409 `REPORT_STATUS_CONFLICT`(`details.status`): `PENDING_REVIEW`가 아님(이미 승인됨 포함).
     * - 409 `REPORT_OUTCOME_REQUIRED`: 결과 분류가 없는 사건 보고서. 409 `REPORT_PREVIEW_REQUIRED`: 기관용·보호자용 미리 보기를 둘 다 확인하지 않은 사건 보고서.
     */
    async approve(actor: ReportActor, reportId: string, traceId: string): Promise<ReportApprovalResponse> {
      if (actor.role !== "SOCIAL_WORKER") {
        throw appErrorOf("AUTH_ROLE_FORBIDDEN");
      }
      return outbox.transaction(async (ctx) => {
        const { tx } = ctx;
        const report = await repo.lockReport(tx, reportId);
        if (!report) {
          throw notFound();
        }
        await assertRecipientAccess(tx, actor, report.recipientId);
        if (report.status !== "PENDING_REVIEW") {
          throw appErrorOf("REPORT_STATUS_CONFLICT", { status: report.status });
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
    },
  };
}

import { DailyReportContent, IncidentReportContent, ReportIndexPayload } from "@ai-care/contracts";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { agencies, guardians, incidents, recipientAssignments, recipients, reportChunks, reportDeliveries, reports, users, visitLogs } from "../db/schema/index.js";
import { buildPseudonymAliases, createPersonalInfoMasker, type PseudonymKind } from "../documents/pseudonymize.js";
import type { Logger } from "../logger.js";
import type { MessageHandler } from "../queue/consumer.js";
import type { DbExecutor, OutboxDatabase } from "../queue/outbox.js";
import { toGuardianDailyCopy, toGuardianIncidentCopy } from "./delivery-copy.js";
import { EMBEDDING_DIM, type Embedder } from "./embedding.js";
import { findHandlingSource } from "./handling-source.js";
import { chunkLines, dailySections, guardianDailySections, guardianIncidentSections, incidentSections, type ReportSection } from "./index-chunks.js";
import { decideIncidentHandling } from "./incident-handling.js";

// `REPORT_INDEX` 처리 (명세 08 F-CHAT-01, 이슈 #165): 승인·전달을 다시 확인 → 구성 항목별 글 → 가명 처리 → 조각 → 임베딩 →
// 같은 보고서·대상·보호자·모델의 이전 조각을 지우고 새 조각 저장(한 트랜잭션).

/** 색인할 수 있는 보고서 상태. 승인한 뒤의 상태뿐입니다. */
const INDEXABLE = ["APPROVED", "DELIVERED", "DELIVERY_FAILED"] as const;

export interface ReportIndexDeps {
  db: OutboxDatabase;
  /** `null`이면 임베딩 설정이 없어 색인하지 않습니다. 나중에 재색인 명령으로 만듭니다. */
  embedder: Embedder | null;
  /** `PSEUDONYM_HMAC_KEY`. `null`이면 색인하지 않습니다. */
  pseudonymKey: string | null;
  /** `chat.chunk_max_chars`, `chat.chunk_overlap_chars` */
  chunk: { chunk_max_chars: number; chunk_overlap_chars: number };
  logger: Logger;
}

export interface IndexedReport {
  target: ReportIndexPayload;
  model: string;
  rows: (typeof reportChunks.$inferInsert)[];
}

type ReportRow = typeof reports.$inferSelect;

/**
 * 본문에 나올 수 있는 등록된 사람. 앞선 사람이 같은 이름의 표기를 갖습니다: 대상자, 이 대상자의 배정 담당자, 기관 직원·안부확인 작성자, 보호자.
 * 암호화된 비상연락망의 이름은 워커에 복호화 권한이 없어 찾지 못합니다.
 */
export async function registeredPeople(db: OutboxDatabase, recipient: { id: string; name: string; agencyId: string }) {
  const person = { id: users.id, name: users.name };
  const assigned = await db.select(person).from(recipientAssignments).innerJoin(users, eq(users.id, recipientAssignments.userId)).where(eq(recipientAssignments.recipientId, recipient.id)).orderBy(users.id);
  const writers = await db.selectDistinct(person).from(visitLogs).innerJoin(users, eq(users.id, visitLogs.careWorkerId)).where(eq(visitLogs.recipientId, recipient.id)).orderBy(users.id);
  const staff = await db.select(person).from(users).where(and(eq(users.agencyId, recipient.agencyId), ne(users.role, "GUARDIAN"))).orderBy(users.id);
  const family = await db.select(person).from(guardians).innerJoin(users, eq(users.id, guardians.userId)).where(eq(guardians.recipientId, recipient.id)).orderBy(users.id);
  const of = (kind: PseudonymKind, list: { id: string; name: string }[]) => list.map((row) => ({ kind, ...row }));
  return [{ kind: "대상자" as const, id: recipient.id, name: recipient.name }, ...of("담당자", [...assigned, ...writers, ...staff]), ...of("보호자", family)];
}

/** 색인할 수 있는 지금 판인지 */
function isCurrent(report: Pick<ReportRow, "status" | "revision">, revision: number): boolean {
  return (INDEXABLE as readonly string[]).includes(report.status) && report.revision === revision;
}

async function isDelivered(db: OutboxDatabase, reportId: string, guardianUserId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: reportDeliveries.id })
    .from(reportDeliveries)
    .where(and(eq(reportDeliveries.reportId, reportId), eq(reportDeliveries.guardianUserId, guardianUserId), eq(reportDeliveries.status, "DELIVERED")))
    .limit(1);
  return row !== undefined;
}

/** 보고서를 색인할 조각으로 만듭니다(저장은 `storeIndexedReport`). 색인할 수 없으면 `null`. */
export async function prepareIndexedReport(deps: ReportIndexDeps, target: ReportIndexPayload, traceId: string): Promise<IndexedReport | null> {
  const { db, logger, embedder, pseudonymKey } = deps;
  const { reportId, revision, audience, guardianUserId } = target;
  if (!embedder || !pseudonymKey) {
    logger.warn("임베딩 설정이 없어 보고서를 색인하지 않음(설정 뒤 재색인 명령 필요)", { reportId, traceId, key: embedder ? "PSEUDONYM_HMAC_KEY" : "EMBEDDING_PROVIDER" });
    return null;
  }
  const [report] = await db.select().from(reports).where(eq(reports.id, reportId)).limit(1);
  if (!report || !isCurrent(report, revision) || (audience === "GUARDIAN" && (!guardianUserId || !(await isDelivered(db, reportId, guardianUserId))))) {
    logger.warn("승인·전달된 지금 판이 아니라 색인하지 않음", { reportId, traceId, audience });
    return null;
  }
  const [recipient] = await db
    .select({
      id: recipients.id,
      name: recipients.name,
      agencyId: recipients.agencyId,
      birthDate: recipients.birthDate,
      addressRegion: recipients.addressRegion,
      agencyName: agencies.name,
      agencyPhone: agencies.phone,
    })
    .from(recipients)
    .innerJoin(agencies, eq(agencies.id, recipients.agencyId))
    .where(eq(recipients.id, report.recipientId))
    .limit(1);
  if (!recipient) return null;
  const [incident] = report.incidentId ? await db.select({ detectedAt: incidents.detectedAt }).from(incidents).where(eq(incidents.id, report.incidentId)).limit(1) : [];
  // 사건 보고서의 날짜는 감지한 날짜(KST), 일일 리포트는 대상 날짜입니다.
  const reportDate = report.reportDate ?? new Date((incident?.detectedAt ?? report.createdAt).getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);

  const people = await registeredPeople(db, recipient);
  let sections: ReportSection[];
  if (audience === "INTERNAL") {
    if (report.type === "DAILY") {
      const approvedByName = people.find((person) => person.id === report.reviewedBy)?.name ?? "";
      sections = dailySections(DailyReportContent.parse(report.content), { approvedByName, approvedAt: report.approvedAt?.toISOString() ?? "" });
    } else {
      sections = incidentSections(IncidentReportContent.parse(report.content));
    }
  } else {
    const agency = { name: recipient.agencyName, phone: recipient.agencyPhone };
    if (report.type === "DAILY") {
      sections = guardianDailySections(toGuardianDailyCopy(DailyReportContent.parse(report.content), { date: reportDate, recipientName: recipient.name }, agency).copy);
    } else {
      const source = report.incidentId ? await findHandlingSource(db, report.incidentId) : null;
      sections = guardianIncidentSections(toGuardianIncidentCopy(IncidentReportContent.parse(report.content), agency, source ? decideIncidentHandling(source) : null).copy);
    }
  }

  // 같은 기관의 다른 대상자 이름도 메모에 잘못 적힐 수 있어 같은 가명 방식으로 가립니다(#897). 챗봇이 실명으로 되돌리는 목록(`registeredPeople`)에는 넣지 않습니다.
  const others = await db.select({ id: recipients.id, name: recipients.name }).from(recipients).where(and(eq(recipients.agencyId, recipient.agencyId), ne(recipients.id, recipient.id))).orderBy(recipients.id);
  const masker = createPersonalInfoMasker(buildPseudonymAliases([...people, ...others.map((row) => ({ kind: "대상자" as const, ...row }))], pseudonymKey), { birthDate: recipient.birthDate, addressRegion: recipient.addressRegion });
  const pieces = sections.flatMap(({ section, lines }) => {
    const masked = masker.mask(lines.join("\n"));
    // 남은 이름이 있으면 모델에 보내지 않습니다.
    if (masker.hasNameLeft(masked)) throw new Error("REPORT_INDEX_NAME_LEFT");
    return chunkLines(masked.split("\n"), deps.chunk.chunk_max_chars, deps.chunk.chunk_overlap_chars).map((contentPseudo, seq) => ({ section, seq, contentPseudo }));
  });
  const vectors = await embedder.embed(pieces.map((piece) => piece.contentPseudo));
  return {
    target,
    model: embedder.model,
    rows: pieces.map((piece, i) => ({
      ...piece,
      reportId,
      revision,
      recipientId: report.recipientId,
      reportType: report.type,
      reportDate,
      audience,
      guardianUserId: audience === "GUARDIAN" ? guardianUserId : null,
      embedding: vectors[i]!,
      embeddingModel: embedder.model,
      embeddingDim: EMBEDDING_DIM,
    })),
  };
}

/** 같은 보고서·대상·보호자·모델의 조각을 새 조각으로 바꿉니다. 그 사이 판이 바뀌었으면 아무것도 하지 않습니다. */
export async function storeIndexedReport(tx: DbExecutor, indexed: IndexedReport): Promise<void> {
  const { reportId, revision, audience, guardianUserId } = indexed.target;
  // 보고서 행을 잠가 같은 보고서의 색인이 겹치거나 옛 판이 새 판을 덮지 않게 합니다.
  const [report] = await tx.select({ status: reports.status, revision: reports.revision }).from(reports).where(eq(reports.id, reportId)).for("update");
  if (!report || !isCurrent(report, revision)) return;
  await tx.execute(sql`
    DELETE FROM report_chunks
    WHERE report_id = ${reportId} AND audience = ${audience} AND guardian_user_id IS NOT DISTINCT FROM ${audience === "GUARDIAN" ? guardianUserId : null}
      AND embedding_model = ${indexed.model}`);
  if (indexed.rows.length > 0) await tx.insert(reportChunks).values(indexed.rows);
}

export function createReportIndexHandler(deps: ReportIndexDeps): MessageHandler<IndexedReport | null, void> {
  return {
    execute: (message) => prepareIndexedReport(deps, ReportIndexPayload.parse(message.payload), message.traceId),
    async commit(tx, _message, indexed) {
      if (indexed) await storeIndexedReport(tx, indexed);
    },
  };
}

/** 색인 대상 전부: 승인한 원본과 전달에 성공한 보호자용 전달본 */
export async function listIndexTargets(db: OutboxDatabase): Promise<ReportIndexPayload[]> {
  const originals = await db
    .select({ reportId: reports.id, revision: reports.revision })
    .from(reports)
    .where(inArray(reports.status, [...INDEXABLE]))
    .orderBy(reports.id);
  const copies = await db
    .select({ reportId: reports.id, revision: reports.revision, guardianUserId: reportDeliveries.guardianUserId })
    .from(reportDeliveries)
    .innerJoin(reports, eq(reports.id, reportDeliveries.reportId))
    .where(and(inArray(reports.status, [...INDEXABLE]), eq(reportDeliveries.audience, "GUARDIAN"), eq(reportDeliveries.status, "DELIVERED")))
    .orderBy(reports.id, reportDeliveries.guardianUserId);
  return [
    ...originals.map((row) => ({ ...row, audience: "INTERNAL" as const, guardianUserId: null })),
    ...copies.map((row) => ({ ...row, audience: "GUARDIAN" as const })),
  ];
}

/**
 * 임베딩 모델을 바꿀 때의 전체 재색인(F-CHAT-01 8번, G-28). `deps.embedder`의 모델 조각을 이전 모델 조각 옆에 넣습니다.
 * 한 건이 실패해도 나머지를 계속하고 실패한 보고서 ID를 돌려줍니다. 다시 실행해도 결과가 같습니다.
 */
export async function reindexReports(deps: ReportIndexDeps & { embedder: Embedder; pseudonymKey: string }): Promise<{ indexed: number; failed: string[] }> {
  const failed: string[] = [];
  let indexed = 0;
  for (const target of await listIndexTargets(deps.db)) {
    try {
      const result = await prepareIndexedReport(deps, target, "reindex");
      if (!result) continue;
      await deps.db.transaction((tx) => storeIndexedReport(tx, result));
      indexed += 1;
    } catch (error) {
      deps.logger.warn("재색인 실패", { reportId: target.reportId, reason: error instanceof Error ? error.name : "UNKNOWN" });
      failed.push(target.reportId);
    }
  }
  return { indexed, failed };
}

/** 재색인 정리: `model` 조각이 있는 대상의 다른 모델 조각만 지웁니다. 새 모델 조각이 없는 대상은 남깁니다. */
export async function cleanupOldModelChunks(db: OutboxDatabase, model: string): Promise<number> {
  const result = await db.execute(sql`
    DELETE FROM report_chunks old WHERE old.embedding_model <> ${model} AND EXISTS (
      SELECT 1 FROM report_chunks fresh
      WHERE fresh.embedding_model = ${model} AND fresh.report_id = old.report_id AND fresh.audience = old.audience
        AND fresh.guardian_user_id IS NOT DISTINCT FROM old.guardian_user_id
    )`);
  return result.rowCount ?? 0;
}

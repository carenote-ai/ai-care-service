import type { Role } from "@ai-care/contracts";
import { appErrorOf, type DetectionConfig } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { buildPseudonymAliases, createPersonalInfoMasker, pseudonymToken } from "@ai-care/shared/documents";
import type { DbExecutor } from "@ai-care/shared/queue";
import { registeredPeople, type Embedder } from "@ai-care/shared/reports";
import { and, cosineDistance, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { z } from "zod";
import { assertRecipientAccess } from "../auth/assignment.js";
import { deliveredToGuardian } from "../reports/guardian-reports.service.js";

// 보고서 챗봇의 권한 기반 검색 (명세 08 F-CHAT-02, 01 7 S20, 이슈 #166). API(`POST /chat/questions`)는 #167(`chat.service.ts`)입니다.
// 권한 조건은 LLM이 아니라 검색 SQL의 WHERE에 먼저 겁니다. 검색한 뒤에 거르지 않습니다.
// 챗봇을 쓰는 사람과 범위는 보안 확인 전입니다(부록 B 122번).

const { guardians, recipientAssignments, recipients, reportChunks, reportDeliveries, reports, users } = schema;

export interface ReportSearchScope {
  recipientId?: string | undefined;
  reportId?: string | undefined;
}

export interface ReportSearchChunk {
  chunkId: string;
  reportId: string;
  reportType: "DAILY" | "INCIDENT";
  /** 보고서 날짜(YYYY-MM-DD) */
  reportDate: string;
  /** 원본(`INTERNAL`)인지 보호자용 전달본(`GUARDIAN`)인지. 구성 항목 번호의 뜻이 다릅니다. */
  audience: "INTERNAL" | "GUARDIAN";
  /** 보고서 구성 항목 번호 */
  section: number;
  /** 가명 처리한 본문 */
  contentPseudo: string;
}

/** 챗봇 질문 응답(#167)이 쓰는 검색 결과. 가명 처리한 질문과, 답의 가명을 실명으로 되돌릴 사람(볼 수 있는 사람)의 표기를 함께 줍니다. */
export interface ReportSearchResult {
  chunks: ReportSearchChunk[];
  /** 실명과 전화번호·주소 등을 가린 질문. LLM에는 원문 대신 이것을 보냅니다. */
  maskedQuestion: string;
  /** 가명 표기(`[대상자:…]`) → 실명. 볼 수 있는 대상자와 그 대상자에 등록된 사람만 담습니다. */
  visibleNames: ReadonlyMap<string, string>;
}

export interface ReportSearchDeps {
  db: NodePgDatabase<typeof schema>;
  /** 색인(#165)과 같은 임베딩 호출. 이 모델로 만든 조각만 찾습니다. */
  embedder: Embedder;
  /** `PSEUDONYM_HMAC_KEY`. 색인과 같은 키라야 같은 사람이 같은 표기가 됩니다. */
  pseudonymKey: string;
  /** `chat.top_k`, `chat.ann_min_rows` */
  config: Pick<DetectionConfig["chat"], "top_k" | "ann_min_rows">;
}

interface Viewer {
  userId: string;
  role: Extract<Role, "CARE_WORKER" | "SOCIAL_WORKER" | "GUARDIAN">;
}

/** 토큰이 아니라 지금 DB의 계정으로 판단합니다. 관리자·대상자·없는 계정·쓸 수 없는 계정은 거부합니다. */
async function viewerOf(db: DbExecutor, userId: string): Promise<Viewer> {
  const [account] = z.uuid().safeParse(userId).success
    ? await db.select({ role: users.role, status: users.status, deletedAt: users.deletedAt }).from(users).where(eq(users.id, userId)).limit(1)
    : [];
  if (!account || account.deletedAt !== null || account.status !== "ACTIVE") throw appErrorOf("AUTH_ACCOUNT_NOT_ACTIVE");
  if (account.role !== "CARE_WORKER" && account.role !== "SOCIAL_WORKER" && account.role !== "GUARDIAN") throw appErrorOf("AUTH_ROLE_FORBIDDEN");
  return { userId, role: account.role };
}

/** 지금 배정된(담당자) 또는 연결이 유지된(보호자) 대상자 */
async function allowedRecipients(db: DbExecutor, viewer: Viewer) {
  const columns = { id: recipients.id, name: recipients.name, agencyId: recipients.agencyId, birthDate: recipients.birthDate, addressRegion: recipients.addressRegion };
  if (viewer.role === "GUARDIAN") {
    return db
      .select(columns)
      .from(guardians)
      .innerJoin(recipients, eq(recipients.id, guardians.recipientId))
      .where(and(eq(guardians.userId, viewer.userId), isNull(guardians.unlinkedAt), isNull(recipients.deletedAt)))
      .orderBy(recipients.id);
  }
  return db
    .select(columns)
    .from(recipientAssignments)
    .innerJoin(recipients, eq(recipients.id, recipientAssignments.recipientId))
    .where(and(eq(recipientAssignments.userId, viewer.userId), isNull(recipients.deletedAt)))
    .orderBy(recipients.id);
}

type AllowedRecipient = Awaited<ReturnType<typeof allowedRecipients>>[number];

/** 고른 범위가 권한 밖이면 403 `RECIPIENT_NOT_ASSIGNED`. 없는 보고서도 같은 응답입니다. */
async function assertScope(db: DbExecutor, viewer: Viewer, scope: ReportSearchScope): Promise<void> {
  if (scope.recipientId !== undefined) await assertRecipientAccess(db, viewer, scope.recipientId);
  if (scope.reportId === undefined) return;
  const [report] = z.uuid().safeParse(scope.reportId).success
    ? await db.select({ recipientId: reports.recipientId }).from(reports).where(eq(reports.id, scope.reportId)).limit(1)
    : [];
  if (!report) throw appErrorOf("RECIPIENT_NOT_ASSIGNED");
  await assertRecipientAccess(db, viewer, report.recipientId);
  if (viewer.role !== "GUARDIAN") return;
  const [delivered] = await db
    .select({ id: reportDeliveries.id })
    .from(reportDeliveries)
    .innerJoin(reports, eq(reports.id, reportDeliveries.reportId))
    .where(and(eq(reports.id, scope.reportId), ...deliveredToGuardian(viewer.userId)))
    .limit(1);
  if (!delivered) throw appErrorOf("RECIPIENT_NOT_ASSIGNED");
}

/** 검색 SQL의 WHERE. 허용 대상자, 대상, 전달받은 보호자, 임베딩 모델, 고른 범위 */
function conditionsFor(db: DbExecutor, viewer: Viewer, recipientIds: string[], model: string, scope: ReportSearchScope): SQL[] {
  const conditions: SQL[] = [
    inArray(reportChunks.recipientId, recipientIds),
    eq(reportChunks.embeddingModel, model),
    // 지금 판의 조각만. 새 판이 색인되기 전의 옛 조각은 빠집니다.
    sql`EXISTS (SELECT 1 FROM ${reports} WHERE ${reports.id} = ${reportChunks.reportId} AND ${reports.revision} = ${reportChunks.revision} AND ${inArray(reports.status, ["APPROVED", "DELIVERED", "DELIVERY_FAILED"])})`,
  ];
  if (viewer.role === "GUARDIAN") {
    const delivered = db
      .select({ reportId: reportDeliveries.reportId })
      .from(reportDeliveries)
      .innerJoin(reports, eq(reports.id, reportDeliveries.reportId))
      .where(and(...deliveredToGuardian(viewer.userId)));
    conditions.push(eq(reportChunks.audience, "GUARDIAN"), eq(reportChunks.guardianUserId, viewer.userId), inArray(reportChunks.reportId, delivered));
  } else {
    conditions.push(eq(reportChunks.audience, "INTERNAL"));
  }
  if (scope.recipientId !== undefined) conditions.push(eq(reportChunks.recipientId, scope.recipientId));
  if (scope.reportId !== undefined) conditions.push(eq(reportChunks.reportId, scope.reportId));
  return conditions;
}

/**
 * 질문 속 실명과 전화번호·주소 등을 가립니다. 실명은 색인과 같은 고정 가명입니다.
 * 볼 수 없는 대상자(같은 기관)의 이름도 가려, 임베딩 모델에 실명이 가지 않게 합니다.
 */
async function maskQuestion(
  db: ReportSearchDeps["db"],
  question: string,
  allowed: readonly AllowedRecipient[],
  key: string,
): Promise<{ masked: string; visibleNames: Map<string, string> }> {
  const people = (await Promise.all(allowed.map((recipient) => registeredPeople(db, recipient)))).flat();
  const others = await db
    .select({ id: recipients.id, name: recipients.name })
    .from(recipients)
    .where(inArray(recipients.agencyId, [...new Set(allowed.map((recipient) => recipient.agencyId))]))
    .orderBy(recipients.id);
  // 같은 이름이면 앞선 사람의 표기를 씁니다. 볼 수 있는 대상자를 맨 앞에 둡니다.
  const ordered = [...people.filter((person) => person.kind === "대상자"), ...people.filter((person) => person.kind !== "대상자"), ...others.map((row) => ({ kind: "대상자" as const, ...row }))];
  const aliases = buildPseudonymAliases(ordered, key);
  // 생년월일·주소 등록 값은 대상자마다 달라 차례로 가립니다. 이름은 첫 번에 모두 바뀝니다.
  const maskers = allowed.map((recipient) => createPersonalInfoMasker(aliases, { birthDate: recipient.birthDate, addressRegion: recipient.addressRegion }));
  const masked = maskers.reduce((text, masker) => masker.mask(text), question);
  if (maskers.some((masker) => masker.hasNameLeft(masked))) throw new Error("CHAT_QUESTION_NAME_LEFT");
  // 볼 수 있는 대상자와 그 대상자에 등록된 사람(색인이 가명으로 바꾼 사람)만 실명으로 되돌립니다. 같은 기관의 다른 대상자는 넣지 않습니다.
  const visibleNames = new Map(people.map((person) => [pseudonymToken(person.kind, person.id, key), person.name] as const));
  return { masked, visibleNames };
}

export function createReportSearch(deps: ReportSearchDeps) {
  const search = createReportSearchWithContext(deps);
  /** 질문과 가까운 조각 `chat.top_k`개를 사용자가 볼 수 있는 범위에서만 찾습니다. */
  return async function searchReportChunks(user: { userId: string }, question: string, scope: ReportSearchScope = {}): Promise<ReportSearchChunk[]> {
    return (await search(user, question, scope)).chunks;
  };
}

/** `createReportSearch`와 같은 검색이고, 가린 질문과 볼 수 있는 사람의 표기를 함께 돌려줍니다(#167). */
export function createReportSearchWithContext({ db, embedder, pseudonymKey, config }: ReportSearchDeps) {
  return async function searchWithContext(user: { userId: string }, question: string, scope: ReportSearchScope = {}): Promise<ReportSearchResult> {
    const viewer = await viewerOf(db, user.userId);
    await assertScope(db, viewer, scope);
    const allowed = await allowedRecipients(db, viewer);
    if (allowed.length === 0) return { chunks: [], maskedQuestion: "", visibleNames: new Map() };

    const { masked, visibleNames } = await maskQuestion(db, question, allowed, pseudonymKey);
    const [vector] = await embedder.embed([masked]);

    const chunks = await db.transaction(async (tx) => {
      const where = and(...conditionsFor(tx, viewer, allowed.map((recipient) => recipient.id), embedder.model, scope));
      const candidates = tx.select({ one: sql`1`.as("one") }).from(reportChunks).where(where).limit(config.ann_min_rows).as("candidates");
      const [counted] = await tx.select({ count: sql<number>`count(*)::int` }).from(candidates);
      // 적으면 이 트랜잭션에서만 색인 탐색을 끄고 정확 검색(HNSW는 bitmap 탐색이 없어 쓰이지 않고, 조건 색인은 bitmap으로 씁니다).
      // 많으면 HNSW 반복 스캔으로 조건에 맞는 조각이 모자라지 않게 합니다(부록 B 145번).
      await tx.execute((counted?.count ?? 0) < config.ann_min_rows ? sql`SET LOCAL enable_indexscan = off` : sql`SET LOCAL hnsw.iterative_scan = strict_order`);
      return tx
        .select({
          chunkId: reportChunks.id,
          reportId: reportChunks.reportId,
          reportType: reportChunks.reportType,
          reportDate: reportChunks.reportDate,
          audience: reportChunks.audience,
          section: reportChunks.section,
          contentPseudo: reportChunks.contentPseudo,
        })
        .from(reportChunks)
        .where(where)
        .orderBy(cosineDistance(reportChunks.embedding, vector!))
        .limit(config.top_k);
    });
    return { chunks, maskedQuestion: masked, visibleNames };
  };
}

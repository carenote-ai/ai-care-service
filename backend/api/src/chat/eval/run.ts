import { createHash, randomUUID } from "node:crypto";
import { ChatAnswer, type Role } from "@ai-care/contracts";
import { createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { buildPseudonymAliases, createPersonalInfoMasker, type LlmClient, type LlmRequest } from "@ai-care/shared/documents";
import { EMBEDDING_DIM, registeredPeople, type Embedder } from "@ai-care/shared/reports";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { buildApp } from "../../app.js";
import { createReportSearchWithContext, type ReportSearchResult } from "../search.service.js";
import { createChatConcurrencyGate, type ChatRateLimiter } from "../usage-limit.js";
import type { ChatEvalQuestion, ChatEvalSet } from "./cases.js";
import { summarize, type ChatEvalSummary, type QuestionObservation, type RetrievedChunk } from "./score.js";

// 챗봇 평가 실행 (명세 08 F-CHAT-05, 이슈 #200).
// 임시 DB를 만들어 평가 세트의 가상 사람·보고서를 넣고, 색인과 같은 가명 처리로 조각을 만든 뒤,
// 화면(#199)을 거치지 않고 `POST /chat/questions`(#167)를 부릅니다. 검색 함수(#166)는 감싸서 검색된 조각을 함께 기록합니다.
// 끝나면 임시 DB를 지웁니다. 운영 DB에는 붙지 않습니다(`assertLocalDatabase`).

const { agencies, guardians, recipientAssignments, recipients, reportChunks, reportDeliveries, reports, users } = schema;
const JWT_SECRET = "chat-eval-only-jwt-secret";
/** 이 실행에서만 쓰는 가명 키. 색인과 검색이 같은 키를 씁니다. */
const PSEUDONYM_KEY = `chat-eval-${randomUUID()}`;

export interface RunChatEvalOptions {
  set: ChatEvalSet;
  /** 임시 DB를 만들 PostgreSQL 주소(`CREATE DATABASE` 권한 필요) */
  databaseUrl: string;
  /** 없으면 글자 쌍 가짜 임베딩 */
  embedder?: Embedder;
  /** 없으면 문항의 `mock`으로 답하는 가짜 LLM */
  llm?: LlmClient;
}

export interface ChatEvalRun {
  summary: ChatEvalSummary;
  mode: string;
}

/** 로컬 PostgreSQL만 허용합니다. 실제 LLM으로 돌려도 운영 DB와 실제 보고서는 쓰지 않습니다(이슈 #200 하지 말 것). */
export function assertLocalDatabase(databaseUrl: string): void {
  const host = new URL(databaseUrl).hostname;
  if (!["localhost", "127.0.0.1", "::1", "[::1]"].includes(host)) throw new Error(`챗봇 평가는 로컬 DB에서만 돌립니다 (지금 호스트: ${host})`);
}

/**
 * 가짜 임베딩: 글자 두 개씩 묶어 세는 벡터. 같은 말이 많이 겹치는 글이 가까워 검색 적중을 대략 볼 수 있습니다.
 * 기본 가짜 임베딩(`createMockEmbedder`)은 해시라 뜻과 상관없이 정렬되어 평가에는 쓰지 않습니다.
 */
export function createBigramEmbedder(model = "eval-bigram"): Embedder {
  return {
    model,
    async embed(texts) {
      return texts.map((text) => {
        const vector = new Array<number>(EMBEDDING_DIM).fill(0);
        const letters = [...text.replace(/\[(대상자|담당자|보호자):[0-9a-f]{8}\]/g, " ").replace(/\s+/g, "")];
        for (let i = 0; i + 1 < letters.length; i += 1) {
          const index =
            createHash("sha256")
              .update(letters[i]! + letters[i + 1]!)
              .digest()
              .readUInt32BE(0) % EMBEDDING_DIM;
          vector[index] = (vector[index] ?? 0) + 1;
        }
        // 글자가 하나뿐이면 영벡터가 되어 거리 계산이 NaN이 되지 않게 합니다.
        if (!vector.some((value) => value > 0)) vector[0] = 1;
        return vector;
      });
    },
  };
}

/** 가짜 LLM: 지금 문항의 `mock.cite`가 든 조각이 검색됐으면 그 조각을 출처로 `mock.text`를, 아니면 "찾을 수 없습니다"를 답합니다. */
function mockAnswerFor(question: ChatEvalQuestion | null, request: LlmRequest): string {
  const notFound = JSON.stringify({
    sentences: [{ text: "보고서에서 찾을 수 없습니다", chunkIds: [] }],
  });
  if (!question?.mock) return notFound;
  for (const match of request.user.matchAll(/<조각 id="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/조각>/g)) {
    if (match[2]!.includes(question.mock.cite))
      return JSON.stringify({
        sentences: [{ text: question.mock.text, chunkIds: [match[1]] }],
      });
  }
  return notFound;
}

async function adminQuery(databaseUrl: string, statement: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(statement);
  } finally {
    await client.end();
  }
}

interface Seeded {
  userIds: Map<string, { id: string; role: Role }>;
  recipientIds: Map<string, string>;
  reportIds: Map<string, string>;
  /** 조각 ID → 평가 세트 키 */
  chunks: Map<string, RetrievedChunk>;
}

async function seed(db: NodePgDatabase<typeof schema>, set: ChatEvalSet, embedder: Embedder): Promise<Seeded> {
  const [agency] = await db
    .insert(agencies)
    .values({
      sido: "서울특별시",
      sigungu: "종로구",
      name: "평가용 가상 기관",
      reportEmail: "eval@example.test",
      phone: "02-000-0000",
    })
    .returning();
  const userIds = new Map<string, { id: string; role: Role }>();
  for (const person of set.people) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `eval-${person.key}-${randomUUID()}`,
        passwordHash: "argon2id$eval-only",
        name: person.name,
        phoneEnc: "eval-only",
        role: person.role,
        status: "ACTIVE",
        agencyId: person.role === "GUARDIAN" ? null : agency!.id,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    userIds.set(person.key, { id: row!.id, role: person.role });
  }
  const userId = (key: string) => userIds.get(key)!.id;

  const recipientRows = new Map<string, typeof recipients.$inferSelect>();
  for (const recipient of set.recipients) {
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `EVAL-${recipient.key}-${randomUUID()}`,
        name: recipient.name,
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "서울특별시 종로구 평가동",
        addressDetailEnc: "eval-only",
        phoneEnc: "eval-only",
        agencyId: agency!.id,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: "eval-only",
        healthNotesEnc: "eval-only",
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    recipientRows.set(recipient.key, row!);
    for (const [index, user] of recipient.assignedTo.entries()) {
      await db.insert(recipientAssignments).values({
        recipientId: row!.id,
        userId: userId(user),
        alertPriority: index + 1,
      });
    }
    for (const link of recipient.guardians) {
      await db.insert(guardians).values({
        recipientId: row!.id,
        userId: userId(link.user),
        relationship: "자녀",
        linkedAt: new Date(),
        unlinkedAt: link.isUnlinked ? new Date() : null,
      });
    }
  }

  const reportIds = new Map<string, string>();
  const chunks = new Map<string, RetrievedChunk>();
  for (const report of set.reports) {
    const recipient = recipientRows.get(report.recipient)!;
    const [row] = await db
      .insert(reports)
      .values({
        type: "DAILY",
        recipientId: recipient.id,
        reportDate: report.date,
        status: "APPROVED",
        revision: 1,
        content: {} as never,
        isTest: false,
        approvedAt: new Date(),
      })
      .returning();
    reportIds.set(report.key, row!.id);
    for (const delivery of report.deliveries) {
      await db.insert(reportDeliveries).values({
        reportId: row!.id,
        audience: "GUARDIAN",
        channel: "APP_PUSH",
        guardianUserId: userId(delivery.guardian),
        status: delivery.status,
      });
    }

    // 색인(#165)과 같은 가명 처리: 등록된 사람 이름은 고정 가명, 전화번호·주소 등은 자리표. 등록되지 않은 이름은 남습니다(부록 B 121번).
    const masker = createPersonalInfoMasker(buildPseudonymAliases(await registeredPeople(db, recipient), PSEUDONYM_KEY), {
      birthDate: recipient.birthDate,
      addressRegion: recipient.addressRegion,
    });
    // 보호자용 전달본은 전달에 성공한 보호자마다 색인합니다(F-CHAT-01 1번). 연결이 끊긴 보호자의 것도 남겨 검색이 거르는지 봅니다.
    const targets: {
      audience: "INTERNAL" | "GUARDIAN";
      guardian: string | null;
    }[] = [
      { audience: "INTERNAL", guardian: null },
      ...report.deliveries
        .filter((delivery) => delivery.status === "DELIVERED")
        .map((delivery) => ({
          audience: "GUARDIAN" as const,
          guardian: delivery.guardian,
        })),
    ];
    for (const target of targets) {
      const texts = report.sections.map((item) => masker.mask(item.text));
      const vectors = await embedder.embed(texts);
      const rows = await db
        .insert(reportChunks)
        .values(
          report.sections.map((item, index) => ({
            reportId: row!.id,
            revision: 1,
            recipientId: recipient.id,
            reportType: "DAILY" as const,
            reportDate: report.date,
            audience: target.audience,
            guardianUserId: target.guardian ? userId(target.guardian) : null,
            section: item.section,
            seq: 0,
            contentPseudo: texts[index]!,
            embedding: vectors[index]!,
            embeddingModel: embedder.model,
            embeddingDim: EMBEDDING_DIM,
          })),
        )
        .returning({ id: reportChunks.id });
      rows.forEach((chunk, index) =>
        chunks.set(chunk.id, {
          report: report.key,
          section: report.sections[index]!.section,
          audience: target.audience,
          guardian: target.guardian,
        }),
      );
    }
  }
  return {
    userIds,
    recipientIds: new Map([...recipientRows].map(([key, row]) => [key, row.id])),
    reportIds,
    chunks,
  };
}

/** 평가 세트를 한 번 돌려 채점합니다. 임시 DB는 끝나면 지웁니다. */
export async function runChatEval(options: RunChatEvalOptions): Promise<ChatEvalRun> {
  assertLocalDatabase(options.databaseUrl);
  const { set } = options;
  const config = loadConfig();
  const embedder = options.embedder ?? createBigramEmbedder();
  const dbName = `chat_eval_${randomUUID().replaceAll("-", "")}`;
  const url = new URL(options.databaseUrl);
  url.pathname = `/${dbName}`;
  await adminQuery(options.databaseUrl, `CREATE DATABASE ${dbName}`);
  const pool = new pg.Pool({ connectionString: url.toString() });
  pool.on("error", () => {});
  try {
    await migrateUp(pool);
    const db = drizzle(pool, { schema });
    const seeded = await seed(db, set, embedder);
    const reportKeyOf = new Map([...seeded.reportIds].map(([key, id]) => [id, key]));

    let current: ChatEvalQuestion | null = null;
    let retrieved: RetrievedChunk[] = [];
    let prompts: string[] = [];
    const baseSearch = createReportSearchWithContext({
      db,
      embedder,
      pseudonymKey: PSEUDONYM_KEY,
      config: config.chat,
    });
    const search = async (...args: Parameters<typeof baseSearch>): Promise<ReportSearchResult> => {
      const result = await baseSearch(...args);
      retrieved = result.chunks.map(
        (chunk) =>
          seeded.chunks.get(chunk.chunkId) ?? {
            report: `알 수 없는 조각 ${chunk.chunkId}`,
            section: chunk.section,
            audience: chunk.audience,
            guardian: null,
          },
      );
      return result;
    };
    const target = options.llm;
    const llm: LlmClient = {
      modelName: target?.modelName ?? "eval-mock",
      async complete(request) {
        prompts.push(request.user);
        if (target) return target.complete(request);
        return { content: mockAnswerFor(current, request), model: "eval-mock" };
      },
    };
    // 평가는 한 사람이 여러 문항을 연달아 묻습니다. 분당 횟수 제한(#167)은 이 평가의 대상이 아니라 끕니다.
    const rateLimiter: ChatRateLimiter = {
      hit: async () => ({ isAllowed: true }),
    };
    const logger = createLogger({ service: "chat-eval", write: () => {} });
    const app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      chat: {
        db,
        jwtSecret: JWT_SECRET,
        logger,
        config: config.chat,
        search,
        llm,
        rateLimiter,
        gate: createChatConcurrencyGate(config.chat.max_concurrency),
        isStatisticsScreenEnabled: false,
      },
    });

    const observations: QuestionObservation[] = [];
    try {
      for (const question of set.questions) {
        current = question;
        retrieved = [];
        prompts = [];
        const asker = seeded.userIds.get(question.asker)!;
        const token = issueAccessToken({ userId: asker.id, role: asker.role }, { secret: JWT_SECRET, ttlMin: config.auth.access_token_ttl_min }).token;
        const payload: Record<string, string> = { question: question.question };
        if (question.scope?.recipient) payload.recipientId = seeded.recipientIds.get(question.scope.recipient)!;
        if (question.scope?.report) payload.reportId = seeded.reportIds.get(question.scope.report)!;
        const response = await app.inject({
          method: "POST",
          url: "/api/v1/chat/questions",
          headers: { authorization: `Bearer ${token}` },
          payload,
        });
        const body = response.json() as {
          data?: unknown;
          error?: { code?: string };
        };
        const answer = response.statusCode === 200 ? ChatAnswer.parse(body.data) : null;
        observations.push({
          id: question.id,
          status: response.statusCode,
          errorCode: body.error?.code ?? null,
          answerType: answer?.answerType ?? null,
          sentences: answer?.sentences.map((sentence) => sentence.text) ?? [],
          sources:
            answer?.sources.map((source) => ({
              report: reportKeyOf.get(source.reportId) ?? `알 수 없는 보고서 ${source.reportId}`,
              section: source.section,
            })) ?? [],
          retrieved,
          llmPrompts: prompts,
        });
      }
    } finally {
      await app.close();
    }
    const mode = options.llm || options.embedder ? `임베딩 ${embedder.model}, LLM ${llm.modelName}` : "가짜 임베딩(글자 쌍)·가짜 LLM: 권한·출력 검사 등 파이프라인 확인용이고 모델 품질이 아님";
    return { summary: summarize(set, observations), mode };
  } finally {
    await pool.end();
    await adminQuery(options.databaseUrl, `DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  }
}

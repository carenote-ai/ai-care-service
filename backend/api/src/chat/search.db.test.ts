import { randomUUID } from "node:crypto";
import { loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { pseudonymToken } from "@ai-care/shared/documents";
import { createMockEmbedder } from "@ai-care/shared/reports";
import { eq } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createReportSearch } from "./search.service.js";

// 이슈 #166 완료 조건: 챗봇 검색은 화면에서 볼 수 있는 것보다 넓게 보지 않습니다.

const { agencies, guardians, recipientAssignments, recipients, reportChunks, reportDeliveries, reports, users } = schema;
const TEST_DB_URL = process.env.TEST_DB_URL;
const KEY = "test-pseudonym-key";
const config = loadConfig().chat;

describe.skipIf(!TEST_DB_URL)("보고서 챗봇의 권한 기반 검색 (#166)", () => {
  const dbName = `chat_search_${randomUUID().replaceAll("-", "")}`;
  let pool: pg.Pool;
  let db: NodePgDatabase<typeof schema>;
  let agencyId: string;
  const sentTexts: string[] = [];
  const mock = createMockEmbedder("model-a");
  const embedder = {
    model: mock.model,
    embed: async (texts: readonly string[]) => {
      sentTexts.push(...texts);
      return mock.embed(texts);
    },
  };
  const search = (overrides: Partial<typeof config> = {}) => createReportSearch({ db, embedder, pseudonymKey: KEY, config: { ...config, ...overrides } });

  const admin = async (statement: string) => {
    const client = new pg.Client({ connectionString: TEST_DB_URL });
    await client.connect();
    await client.query(statement);
    await client.end();
  };

  beforeAll(async () => {
    await admin(`CREATE DATABASE ${dbName}`);
    const url = new URL(TEST_DB_URL as string);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    const [agency] = await db.insert(agencies).values({ sido: "서울특별시", sigungu: "종로구", name: "시범 기관", reportEmail: "agency@example.test", phone: "02-000-0000" }).returning();
    agencyId = agency!.id;
  }, 60_000);
  afterAll(async () => {
    await pool?.end();
    await admin(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
  });
  beforeEach(async () => {
    sentTexts.length = 0;
    await db.delete(reportChunks);
  });

  async function user(role: "CARE_WORKER" | "SOCIAL_WORKER" | "GUARDIAN" | "ADMIN", name = "박담당") {
    const [row] = await db
      .insert(users)
      .values({
        loginId: randomUUID(),
        passwordHash: "argon2id$test",
        name,
        phoneEnc: "test-only",
        role,
        status: "ACTIVE",
        agencyId: role === "GUARDIAN" ? null : agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return row!.id;
  }

  async function recipient(name = "김가상") {
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `R-${randomUUID()}`,
        name,
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "서울특별시 종로구 테스트동",
        addressDetailEnc: "test-only",
        phoneEnc: "test-only",
        agencyId,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: "test-only",
        healthNotesEnc: "test-only",
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    return row!.id;
  }

  const vectorOf = async (text: string) => (await mock.embed([text]))[0]!;

  let day = 0;
  async function report(recipientId: string, options: { status?: "APPROVED" | "PENDING_REVIEW"; revision?: number } = {}) {
    day += 1;
    const reportDate = new Date(Date.UTC(2026, 0, day)).toISOString().slice(0, 10);
    const [row] = await db
      .insert(reports)
      .values({ type: "DAILY", recipientId, reportDate, status: options.status ?? "APPROVED", revision: options.revision ?? 1, content: {} as never, isTest: false, approvedAt: new Date() })
      .returning();
    return row!.id;
  }

  async function chunks(reportId: string, recipientId: string, count: number, options: { guardianUserId?: string; model?: string; revision?: number } = {}) {
    const rows = [];
    for (let seq = 0; seq < count; seq += 1) {
      const contentPseudo = `조각 ${reportId} ${options.guardianUserId ?? "원본"} ${seq}`;
      rows.push({
        reportId,
        revision: options.revision ?? 1,
        recipientId,
        reportType: "DAILY" as const,
        reportDate: "2026-12-09",
        audience: options.guardianUserId ? ("GUARDIAN" as const) : ("INTERNAL" as const),
        guardianUserId: options.guardianUserId ?? null,
        section: 1,
        seq,
        contentPseudo,
        embedding: await vectorOf(contentPseudo),
        embeddingModel: options.model ?? "model-a",
        embeddingDim: 1024,
      });
    }
    await db.insert(reportChunks).values(rows);
  }

  const assign = (recipientId: string, userId: string) => db.insert(recipientAssignments).values({ recipientId, userId, alertPriority: 1 });
  const link = (recipientId: string, userId: string) => db.insert(guardians).values({ recipientId, userId, relationship: "자녀", linkedAt: new Date() });
  const deliver = (reportId: string, guardianUserId: string, status: "DELIVERED" | "PENDING" = "DELIVERED") =>
    db.insert(reportDeliveries).values({ reportId, audience: "GUARDIAN", channel: "APP_PUSH", guardianUserId, status });
  const reportIds = (found: { reportId: string }[]) => [...new Set(found.map((chunk) => chunk.reportId))].sort();

  it("생활지원사는 배정 대상자의 원본만 찾는다", async () => {
    const staff = await user("CARE_WORKER");
    const guardian = await user("GUARDIAN");
    const mine = await recipient();
    const other = await recipient("최타인");
    await assign(mine, staff);
    await link(mine, guardian);
    const myReport = await report(mine);
    const otherReport = await report(other);
    await chunks(myReport, mine, 2);
    await chunks(myReport, mine, 2, { guardianUserId: guardian });
    await chunks(otherReport, other, 2);
    const found = await search()({ userId: staff }, "최타인 어르신은 어땠나요");
    expect(reportIds(found)).toEqual([myReport]);
    expect(found).toHaveLength(2);
    expect(found.every((chunk) => chunk.contentPseudo.includes("원본"))).toBe(true);
  });

  it("지난 판·승인 전·다른 임베딩 모델의 조각은 찾지 않는다", async () => {
    const staff = await user("SOCIAL_WORKER");
    const mine = await recipient();
    await assign(mine, staff);
    await chunks(await report(mine, { revision: 2 }), mine, 1, { revision: 1 });
    await chunks(await report(mine, { status: "PENDING_REVIEW" }), mine, 1);
    await chunks(await report(mine), mine, 1, { model: "model-old" });
    expect(await search()({ userId: staff }, "오늘")).toEqual([]);
  });

  it("보호자는 본인에게 전달된 전달본만 찾는다", async () => {
    const guardian = await user("GUARDIAN", "이보호");
    const sibling = await user("GUARDIAN", "이형제");
    const mine = await recipient();
    await link(mine, guardian);
    await link(mine, sibling);
    const delivered = await report(mine);
    const pending = await report(mine);
    const toSibling = await report(mine);
    await deliver(delivered, guardian);
    await deliver(pending, guardian, "PENDING");
    await deliver(toSibling, sibling);
    await chunks(delivered, mine, 2);
    await chunks(delivered, mine, 2, { guardianUserId: guardian });
    await chunks(pending, mine, 2, { guardianUserId: guardian });
    await chunks(toSibling, mine, 2, { guardianUserId: sibling });
    const found = await search()({ userId: guardian }, "어땠나요");
    expect(reportIds(found)).toEqual([delivered]);
    expect(found.every((chunk) => chunk.contentPseudo.includes(guardian))).toBe(true);
    await expect(search()({ userId: guardian }, "질문", { reportId: toSibling })).rejects.toMatchObject({ code: "RECIPIENT_NOT_ASSIGNED" });
    await expect(search()({ userId: guardian }, "질문", { reportId: pending })).rejects.toMatchObject({ code: "RECIPIENT_NOT_ASSIGNED" });
    expect(reportIds(await search()({ userId: guardian }, "질문", { reportId: delivered }))).toEqual([delivered]);
  });

  it("배정이나 보호자 연결을 해제한 직후의 질문에서 그 대상자가 빠진다", async () => {
    const staff = await user("CARE_WORKER");
    const guardian = await user("GUARDIAN");
    const mine = await recipient();
    await assign(mine, staff);
    await link(mine, guardian);
    const reportId = await report(mine);
    await deliver(reportId, guardian);
    await chunks(reportId, mine, 1);
    await chunks(reportId, mine, 1, { guardianUserId: guardian });
    expect(await search()({ userId: staff }, "질문")).toHaveLength(1);
    expect(await search()({ userId: guardian }, "질문")).toHaveLength(1);
    await db.delete(recipientAssignments).where(eq(recipientAssignments.userId, staff));
    await db.update(guardians).set({ unlinkedAt: new Date() }).where(eq(guardians.userId, guardian));
    expect(await search()({ userId: staff }, "질문")).toEqual([]);
    expect(await search()({ userId: guardian }, "질문")).toEqual([]);
  });

  it.each([
    ["정확 검색", config.ann_min_rows],
    ["HNSW 반복 스캔", 1],
  ])("대상자 100명 가운데 배정된 1명의 조각 6개를 돌려준다(%s)", async (_label, annMinRows) => {
    const staff = await user("CARE_WORKER");
    let mine = "";
    for (let i = 0; i < 100; i += 1) {
      const id = await recipient(`대상${i}번`);
      await chunks(await report(id), id, 8);
      if (i === 57) mine = id;
    }
    await assign(mine, staff);
    const found = await search({ ann_min_rows: annMinRows })({ userId: staff }, "어땠나요");
    expect(found).toHaveLength(6);
    const owners = await db.selectDistinct({ id: reportChunks.recipientId }).from(reportChunks).where(eq(reportChunks.reportId, found[0]!.reportId));
    expect(owners).toEqual([{ id: mine }]);
    expect(reportIds(found)).toHaveLength(1);
  });

  it("배정되지 않은 대상자·보고서를 범위로 보내면 403 RECIPIENT_NOT_ASSIGNED다", async () => {
    const staff = await user("CARE_WORKER");
    const mine = await recipient();
    const other = await recipient();
    await assign(mine, staff);
    const otherReport = await report(other);
    for (const scope of [{ recipientId: other }, { reportId: otherReport }, { reportId: randomUUID() }]) {
      await expect(search()({ userId: staff }, "질문", scope)).rejects.toMatchObject({ code: "RECIPIENT_NOT_ASSIGNED" });
    }
    expect(sentTexts).toEqual([]);
  });

  it("관리자 계정과 대상자 폰(사용자가 아닌 ID)은 거부하고 임베딩도 부르지 않는다", async () => {
    const admin = await user("ADMIN");
    const mine = await recipient();
    await chunks(await report(mine), mine, 1);
    await expect(search()({ userId: admin }, "질문")).rejects.toMatchObject({ code: "AUTH_ROLE_FORBIDDEN" });
    await expect(search()({ userId: mine }, "질문")).rejects.toMatchObject({ code: "AUTH_ACCOUNT_NOT_ACTIVE" });
    expect(sentTexts).toEqual([]);
  });

  it("질문 속 실명·전화번호는 색인과 같은 가명으로 바꿔 임베딩한다(볼 수 없는 대상자 포함)", async () => {
    const staff = await user("CARE_WORKER", "박담당");
    const mine = await recipient("김가상");
    await recipient("최타인");
    await assign(mine, staff);
    await search()({ userId: staff }, "김가상 어르신과 최타인 어르신, 010-1234-5678 박담당 기록");
    const [sent] = sentTexts;
    for (const secret of ["김가상", "최타인", "박담당", "010-1234-5678"]) expect(sent).not.toContain(secret);
    expect(sent).toContain(pseudonymToken("대상자", mine, KEY));
  });
});

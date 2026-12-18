import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox, type Outbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";
import type { RecipientDeviceVerifier } from "./help-requests.routes.js";

// 이슈 #170: 도움 요청·취소·본인 확인 API를 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 이 시험은 `Bearer phone:<대상자 폰 ID>:<대상자 ID>` 모양의 가짜 토큰을 읽는 확인 함수를 넘깁니다. 실제 대상자 폰 토큰 경로는 `help-requests.recipient-phone.db.test.ts`가 봅니다.
// 119 접수는 부른 것만 기록합니다(접수 자체는 공통 함수 시험이 봅니다). 사람·주소·전화번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const RECIPIENT_NAME = "가상대상자김순자";
const ADDRESS_PLAIN = "가상아파트 비밀동 999호";
const { agencies, incidents, recipients } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string };
}

describe.skipIf(!TEST_DB_URL)("도움 요청 API (#170)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: Outbox;
  let app: FastifyInstance;
  let agencyId: string;
  const reported: string[] = [];
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
  const quiet = createLogger({ service: "test", write: () => undefined });

  const verifyRecipientDevice: RecipientDeviceVerifier = async (request) => {
    const match = /^Bearer phone:([0-9a-f-]{36}):([0-9a-f-]{36})$/.exec(request.headers.authorization ?? "");
    return match ? { recipientDeviceId: match[1]!, recipientId: match[2]! } : null;
  };

  const makeApp = () =>
    buildApp({
      logger: quiet,
      checkDatabase: async () => undefined,
      helpRequests: {
        outbox,
        config,
        logger: quiet,
        sendOpsAlert: async () => ({ status: "SENT", attempts: 1 }),
        reportHelp119: async (incident) => void reported.push(incident.id),
        verifyRecipientDevice,
      },
    });

  beforeAll(async () => {
    dbName = `ai_care_test_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const url = new URL(TEST_DB_URL as string);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger: createLogger({ service: "test", write: () => undefined }) });
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
    app = await makeApp();
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  async function request(url: string, token: string | null, payload?: unknown) {
    const res = await app.inject({ method: "POST", url: `/api/v1${url}`, headers: token ? { authorization: token } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
    return { status: res.statusCode, body: JSON.parse(res.body) as Body, raw: res.body };
  }

  async function makeRecipient() {
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(3).toString("hex").toUpperCase()}`,
        name: RECIPIENT_NAME,
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: await cipher.encrypt("address", ADDRESS_PLAIN),
        phoneEnc: await cipher.encrypt("phone", "010-9999-8888"),
        agencyId,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", JSON.stringify([{ name: "가상보호자", relationship: "자녀", phone: "010-7777-6666" }])),
        livingNotes: "가상 생활환경 메모",
        healthNotesEnc: await cipher.encrypt("health", "가상 기저질환 메모"),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    return recipient!;
  }
  const phoneToken = (recipientId: string) => `Bearer phone:${randomUUID()}:${recipientId}`;

  it("대상자 폰 토큰이 없거나 맞지 않으면 401", async () => {
    expect((await request("/help-requests", null, { clientRequestId: randomUUID() })).status).toBe(401);
    expect((await request("/help-requests", "Bearer nope", { clientRequestId: randomUUID() })).body.error?.code).toBe("AUTH_TOKEN_INVALID");
  });

  it("도움 요청은 201과 취소 마감을 돌려주고, 같은 요청 ID면 같은 사건, 응답에 개인정보가 없다", async () => {
    const recipient = await makeRecipient();
    const token = phoneToken(recipient.id);
    const clientRequestId = randomUUID();
    const res = await request("/help-requests", token, { clientRequestId });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ status: "ESCALATED_119", isMerged: false });
    expect(typeof res.body.data.cancelDeadlineAt).toBe("string");
    expect(res.raw).not.toContain(RECIPIENT_NAME);
    expect(res.raw).not.toContain("010-");
    const again = await request("/help-requests", token, { clientRequestId });
    expect(again.body.data.incidentId).toBe(res.body.data.incidentId);
    expect(await db.select().from(incidents).where(eq(incidents.recipientId, recipient.id))).toHaveLength(1);
  });

  it("형식이 틀리면 400", async () => {
    const recipient = await makeRecipient();
    expect((await request("/help-requests", phoneToken(recipient.id), { clientRequestId: "x" })).status).toBe(400);
  });

  it("유예 안의 취소는 DISMISSED·SELF_CONFIRM, 유예가 지나면 409, 다른 대상자 폰이면 404", async () => {
    const recipient = await makeRecipient();
    const other = await makeRecipient();
    const token = phoneToken(recipient.id);
    const a = (await request("/help-requests", token, { clientRequestId: randomUUID() })).body.data.incidentId as string;
    expect((await request(`/help-requests/${a}/cancellation`, phoneToken(other.id))).status).toBe(404);
    const cancelled = await request(`/help-requests/${a}/cancellation`, token);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data).toEqual({ incidentId: a, status: "DISMISSED", closeMethod: "SELF_CONFIRM" });

    const b = (await request("/help-requests", token, { clientRequestId: randomUUID() })).body.data.incidentId as string;
    await db.update(incidents).set({ timerDueAt: new Date(Date.now() - 1000) }).where(eq(incidents.id, b));
    const late = await request(`/help-requests/${b}/cancellation`, token);
    expect([late.status, late.body.error?.code]).toEqual([409, "HELP_REQUEST_NOT_CANCELLABLE"]);
  });

  it(`1시간 상한(${config.help.request_max_per_hour}번)을 넘으면 429 HELP_REQUEST_LIMITED이고 사건을 만들지 않는다`, async () => {
    const recipient = await makeRecipient();
    const token = phoneToken(recipient.id);
    for (let i = 0; i < config.help.request_max_per_hour; i += 1) {
      const id = (await request("/help-requests", token, { clientRequestId: randomUUID() })).body.data.incidentId as string;
      await request(`/help-requests/${id}/cancellation`, token);
    }
    const limited = await request("/help-requests", token, { clientRequestId: randomUUID() });
    expect([limited.status, limited.body.error?.code]).toEqual([429, "HELP_REQUEST_LIMITED"]);
    expect(await db.select().from(incidents).where(eq(incidents.recipientId, recipient.id))).toHaveLength(config.help.request_max_per_hour);
  });

  it("본인 확인 HELP는 바로 119로 넘기고, OK는 낙상 사건이 아니면 409", async () => {
    const recipient = await makeRecipient();
    const token = phoneToken(recipient.id);
    const [fall] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261214-${randomBytes(4).toString("hex")}`,
        recipientId: recipient.id,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: new Date(),
        receivedAt: new Date(),
        currentStep: 1,
      })
      .returning();
    const res = await request(`/incidents/${fall!.id}/self-check`, token, { reply: "HELP" });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ incidentId: fall!.id, status: "ESCALATED_119", reply: "HELP" });
    expect(reported).toContain(fall!.id);
    expect((await request(`/incidents/${fall!.id}/self-check`, token, { reply: "OK" })).body.error?.code).toBe("INCIDENT_CHECK_NOT_PENDING");
    const [row] = await db.select().from(incidents).where(and(eq(incidents.id, fall!.id)));
    expect(row!.status).toBe("ESCALATED_119");
  });
});

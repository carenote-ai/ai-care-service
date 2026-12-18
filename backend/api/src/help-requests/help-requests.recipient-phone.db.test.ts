import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { requestSelfChecks } from "@ai-care/shared/escalation";
import { createOutbox, type Outbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";
import { createRecipientDeviceVerifier, signRecipientDeviceToken } from "../recipient-devices/index.js";

// 이슈 #170: 실제 대상자 폰 토큰(#169, `recipient_devices`)으로 도움 요청·취소·본인 확인의 답과 `GET /recipient-devices/me`를 실제 PostgreSQL로 확인합니다.
// `help-requests.db.test.ts`는 가짜 확인 함수를 쓰고, 이 시험은 `main.ts`가 연결하는 것과 같은 확인 함수(`createRecipientDeviceVerifier`)를 씁니다.
// 119 접수는 부른 것만 기록합니다. 사람·주소·전화번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = "test-only-recipient-phone-secret";
const RECIPIENT_NAME = "가상대상자김순자";
const ADDRESS_PLAIN = "가상아파트 비밀동 999호";
const { agencies, emergencyCalls, incidents, notifications, recipientDevices, recipients } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string };
}

describe.skipIf(!TEST_DB_URL)("대상자 폰 토큰으로 부르는 도움 요청·me (#170)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: Outbox;
  let app: FastifyInstance;
  let agencyId: string;
  const reported: string[] = [];
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
  const quiet = createLogger({ service: "test", write: () => undefined });

  beforeAll(async () => {
    dbName = `ai_care_test_${randomBytes(6).toString("hex")}`;
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
    const url = new URL(TEST_DB_URL as string);
    url.pathname = `/${dbName}`;
    pool = new pg.Pool({ connectionString: url.toString() });
    pool.on("error", () => {});
    await migrateUp(pool);
    db = drizzle(pool, { schema });
    outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger: quiet });
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
    app = await buildApp({
      logger: quiet,
      checkDatabase: async () => undefined,
      recipientDevices: { db, config, logger: quiet, jwtSecret: SECRET },
      helpRequests: {
        outbox,
        config,
        logger: quiet,
        sendOpsAlert: async () => ({ status: "SENT", attempts: 1 }),
        reportHelp119: async (incident) => void reported.push(incident.id),
        verifyRecipientDevice: createRecipientDeviceVerifier({ db, jwtSecret: SECRET }),
      },
    });
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  async function call(method: "GET" | "POST", url: string, token: string | null, payload?: unknown) {
    const res = await app.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {}, ...(payload === undefined ? {} : { payload: payload as object }) });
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

  /** 대상자와 그 대상자의 대상자 폰 한 대(실제 행)를 만들고, 등록 교환이 주는 것과 같은 토큰을 서명합니다. */
  async function phoneFor(recipientId?: string) {
    const id = recipientId ?? (await makeRecipient()).id;
    const tokenId = randomUUID();
    const [phone] = await db.insert(recipientDevices).values({ recipientId: id, tokenId, appVersion: "1.0.0" }).returning();
    return { recipientId: id, phoneId: phone!.id, token: signRecipientDeviceToken({ recipientDeviceId: phone!.id, tokenId }, SECRET) };
  }

  async function fallIncident(recipientId: string) {
    const [fall] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261218-${randomBytes(4).toString("hex")}`,
        recipientId,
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
    return fall!;
  }

  it("토큰이 없거나 사용자 토큰·서명이 다르면 도움 요청과 me 모두 401", async () => {
    expect((await call("POST", "/help-requests", null, { clientRequestId: randomUUID() })).status).toBe(401);
    const forged = signRecipientDeviceToken({ recipientDeviceId: randomUUID(), tokenId: randomUUID() }, "다른-서명-키");
    expect((await call("POST", "/help-requests", forged, { clientRequestId: randomUUID() })).status).toBe(401);
    expect((await call("GET", "/recipient-devices/me", forged)).status).toBe(401);
  });

  it("도움 요청 뒤 me는 남은 취소 시간과 접수 전 결과를 주고, 취소하면 도움 요청이 사라진다", async () => {
    const phone = await phoneFor();
    const before = await call("GET", "/recipient-devices/me", phone.token);
    expect(before.status).toBe(200);
    expect(before.body.data).toMatchObject({ recipientDeviceId: phone.phoneId, status: "ACTIVE", helpRequest: null, selfCheck: null });

    const created = await call("POST", "/help-requests", phone.token, { clientRequestId: randomUUID() });
    expect(created.status).toBe(201);
    const incidentId = created.body.data.incidentId as string;

    const during = (await call("GET", "/recipient-devices/me", phone.token)).body.data.helpRequest;
    expect(during).toMatchObject({ incidentId, status: "ESCALATED_119", callResult: "PENDING" });
    expect(during.cancelRemainingSec).toBeGreaterThanOrEqual(1);
    expect(during.cancelRemainingSec).toBeLessThanOrEqual(config.help.cancel_grace_sec);

    const cancelled = await call("POST", `/help-requests/${incidentId}/cancellation`, phone.token);
    expect(cancelled.body.data).toEqual({ incidentId, status: "DISMISSED", closeMethod: "SELF_CONFIRM" });
    expect((await call("GET", "/recipient-devices/me", phone.token)).body.data.helpRequest).toBeNull();
    expect(reported).not.toContain(incidentId);
  });

  it("취소 유예가 지나면 남은 시간이 null이고, 119가 접수되면 callResult가 ACCEPTED다", async () => {
    const phone = await phoneFor();
    const incidentId = (await call("POST", "/help-requests", phone.token, { clientRequestId: randomUUID() })).body.data.incidentId as string;
    await db.update(incidents).set({ timerDueAt: new Date(Date.now() - 1000) }).where(eq(incidents.id, incidentId));
    expect((await call("GET", "/recipient-devices/me", phone.token)).body.data.helpRequest).toMatchObject({ incidentId, cancelRemainingSec: null, callResult: "PENDING" });

    await db.insert(emergencyCalls).values({ incidentId, trigger: "HELP_REQUEST", payloadEnc: "test-only", sentAt: new Date(), result: "SENT", acceptedAt: new Date(), acceptNo: "mock-1" });
    expect((await call("GET", "/recipient-devices/me", phone.token)).body.data.helpRequest).toMatchObject({ incidentId, cancelRemainingSec: null, callResult: "ACCEPTED" });
    const late = await call("POST", `/help-requests/${incidentId}/cancellation`, phone.token);
    expect([late.status, late.body.error?.code]).toEqual([409, "HELP_REQUEST_NOT_CANCELLABLE"]);
  });

  it("me는 다른 대상자의 도움 요청을 보여 주지 않는다", async () => {
    const mine = await phoneFor();
    const other = await phoneFor();
    await call("POST", "/help-requests", other.token, { clientRequestId: randomUUID() });
    expect((await call("GET", "/recipient-devices/me", mine.token)).body.data.helpRequest).toBeNull();
  });

  it("본인 확인을 보낸 폰의 me에 selfCheck가 있고, 답하면 사라진다(OK는 오탐으로 끝)", async () => {
    const phone = await phoneFor();
    const otherPhone = await phoneFor();
    const fall = await fallIncident(phone.recipientId);
    await outbox.transaction((ctx) => requestSelfChecks(ctx, { incidentId: fall.id, traceId: fall.traceId, phoneIds: [phone.phoneId], at: new Date() }));
    const [note] = await db.select().from(notifications).where(eq(notifications.incidentId, fall.id));
    expect([note!.type, note!.channel, note!.recipientDeviceId, note!.userId]).toEqual(["SELF_CHECK", "EMERGENCY", phone.phoneId, null]);

    const pending = (await call("GET", "/recipient-devices/me", phone.token)).body.data.selfCheck;
    expect(pending.incidentId).toBe(fall.id);
    expect(typeof pending.requestedAt).toBe("string");
    expect((await call("GET", "/recipient-devices/me", otherPhone.token)).body.data.selfCheck).toBeNull();

    const replied = await call("POST", `/incidents/${fall.id}/self-check`, phone.token, { reply: "OK" });
    expect(replied.status).toBe(200);
    expect(replied.body.data).toMatchObject({ incidentId: fall.id, status: "DISMISSED", reply: "OK" });
    expect((await call("GET", "/recipient-devices/me", phone.token)).body.data.selfCheck).toBeNull();
    const [row] = await db.select().from(incidents).where(eq(incidents.id, fall.id));
    expect([row!.status, row!.closeMethod]).toEqual(["DISMISSED", "SELF_CONFIRM"]);
  });

  it("본인 확인 HELP는 재확인 없이 바로 119로 넘기고 me의 selfCheck는 사라진다", async () => {
    const phone = await phoneFor();
    const fall = await fallIncident(phone.recipientId);
    await outbox.transaction((ctx) => requestSelfChecks(ctx, { incidentId: fall.id, traceId: fall.traceId, phoneIds: [phone.phoneId], at: new Date() }));
    const res = await call("POST", `/incidents/${fall.id}/self-check`, phone.token, { reply: "HELP" });
    expect(res.body.data).toMatchObject({ status: "ESCALATED_119", reply: "HELP" });
    expect(reported).toContain(fall.id);
    expect((await call("GET", "/recipient-devices/me", phone.token)).body.data.selfCheck).toBeNull();
  });

  it("연결을 끊은 폰은 도움 요청·me·본인 확인 모두 401 DEVICE_TOKEN_REVOKED", async () => {
    const phone = await phoneFor();
    await db.update(recipientDevices).set({ revokedAt: new Date() }).where(eq(recipientDevices.id, phone.phoneId));
    const help = await call("POST", "/help-requests", phone.token, { clientRequestId: randomUUID() });
    expect([help.status, help.body.error?.code]).toEqual([401, "DEVICE_TOKEN_REVOKED"]);
    expect((await call("GET", "/recipient-devices/me", phone.token)).body.error?.code).toBe("DEVICE_TOKEN_REVOKED");
    expect(await db.select().from(incidents).where(eq(incidents.recipientId, phone.recipientId))).toHaveLength(0);
  });
});

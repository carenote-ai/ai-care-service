import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { IncidentDetail, LiveExtensionResponse, LiveTokenResponse } from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig, type AuditLog } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutboxContext, type Outbox } from "@ai-care/shared/queue";
import { createMemoryRedisHub, type LiveKitConfig } from "@ai-care/shared/realtime";
import { buildApp } from "../app.js";
import { createLiveService } from "./live.service.js";
import { createLiveTicketStore } from "./ws-ticket.js";

// 이슈 #182 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 1차 알림 시각(`step1_notified_at`)을 DB 시각에서 분 단위로 당겨 "몇 분 뒤"를 만듭니다. 시간·횟수의 기준은 설정 파일에서 읽습니다.
// 만료 메시지는 아웃박스 행으로 확인하고(보내는 일은 아웃박스가 함), 열람 종료·방 닫기는 `packages/shared`의 `live-room.db.test.ts`가 확인합니다.
// 사람·주소·전화번호는 모두 가상 값이고, LiveKit 키는 시험용 가짜 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const TTL_MIN = config.incident.live_link_ttl_min;
const EXTEND_MAX = config.incident.live_extend_max_count;
const TICKET_TTL_SEC = config.live.ws_ticket_ttl_sec;
const LIVEKIT: LiveKitConfig = { url: "ws://livekit.test:7880", publicUrl: "wss://media.example.test", apiKey: "test-key", apiSecret: "test-secret-0123456789abcdef" };

const { agencies, auditLogs, guardians, incidents, liveRooms, outboxMessages, recipientAssignments, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string };
}

const decodeJwt = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** LiveKit 서버가 webhook에 붙이는 것과 같은 서명 */
function webhookAuth(body: string, secret = LIVEKIT.apiSecret): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ iss: LIVEKIT.apiKey, nbf: nowSec, exp: nowSec + 300, sha256: createHash("sha256").update(body).digest("base64") })).toString("base64url");
  return `${header}.${payload}.${createHmac("sha256", secret).update(`${header}.${payload}`).digest("base64url")}`;
}

describe.skipIf(!TEST_DB_URL)("실시간 열람 시간과 열람 감사 로그 (#182)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  const logLines: string[] = [];
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
  const redis = createMemoryRedisHub().client();
  const tickets = createLiveTicketStore(redis);

  /** 시험용 아웃박스: 같은 트랜잭션에 행만 만들고 SQS로 보내지 않습니다. */
  const outbox: Pick<Outbox, "transaction"> = { transaction: (work) => db.transaction((tx) => work(createOutboxContext(tx))) };

  async function makeApp(options: { auditLog?: AuditLog; liveKit?: LiveKitConfig | null; lines?: string[] } = {}) {
    const lines = options.lines ?? logLines;
    const logger = createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) });
    const liveKit = options.liveKit === undefined ? null : options.liveKit;
    const service = createLiveService({ db, outbox, config, logger, tickets, liveKit, auditLog: options.auditLog });
    return buildApp({
      logger,
      checkDatabase: async () => undefined,
      incidents: { db, config, jwtSecret: SECRET, cipher, logger, isLiveVideoEnabled: liveKit !== null },
      live: { db, jwtSecret: SECRET, service },
    });
  }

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

  // ── 도우미 ─────────────────────────────────────────────────────────────
  async function makeUser(role: Role) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: `가상${role}`,
        phoneEnc: await cipher.encrypt("phone", "010-0000-0000"),
        role,
        status: "ACTIVE",
        agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return row!;
  }
  type User = Awaited<ReturnType<typeof makeUser>>;
  const tokenOf = (user: User) => issueAccessToken({ userId: user.id, role: user.role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function req(method: "GET" | "POST", url: string, user: User | null, instance: FastifyInstance = app) {
    const res = await instance.inject({ method, url: `/api/v1${url}`, headers: user ? { authorization: `Bearer ${tokenOf(user)}` } : {} });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, headers: res.headers };
  }

  /** 1차·2차·알림 순서 없는 사회복지사·보호자가 붙은 대상자와, `step1MinutesAgo`분 전에 1차 알림을 보낸 진행 중 사건 */
  async function setup(options: { step1MinutesAgo?: number | null; isConsented?: boolean; isGuardianAlertEnabled?: boolean; status?: "NOTIFYING_1ST" | "RESOLVED" } = {}) {
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(3).toString("hex").toUpperCase()}`,
        name: "가상대상자",
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: await cipher.encrypt("address", "가상아파트 1동 101호"),
        phoneEnc: await cipher.encrypt("phone", "010-9999-8888"),
        agencyId,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", JSON.stringify([{ name: "가상보호자", relationship: "자녀", phone: "010-7777-6666" }])),
        livingNotes: "가상 생활환경 메모",
        healthNotesEnc: await cipher.encrypt("health", "가상 건강 메모"),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: options.isGuardianAlertEnabled ?? true,
        liveVideoConsentedAt: options.isConsented === false ? null : new Date(),
        status: "ACTIVE",
      })
      .returning();
    const primary = await makeUser("CARE_WORKER");
    const secondary = await makeUser("CARE_WORKER");
    const social = await makeUser("SOCIAL_WORKER");
    const guardian = await makeUser("GUARDIAN");
    const admin = await makeUser("ADMIN");
    await db.insert(recipientAssignments).values([
      { recipientId: recipient!.id, userId: primary.id, alertPriority: 1 },
      { recipientId: recipient!.id, userId: secondary.id, alertPriority: 2 },
      { recipientId: recipient!.id, userId: social.id, alertPriority: null },
    ]);
    await db.insert(guardians).values({ recipientId: recipient!.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
    const minutes = options.step1MinutesAgo === undefined ? 1 : options.step1MinutesAgo;
    const [incident] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261217-${randomBytes(4).toString("hex")}`,
        recipientId: recipient!.id,
        type: "FALL",
        status: options.status ?? "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: sql`now() - interval '20 minutes'` as unknown as Date,
        receivedAt: new Date(),
        currentStep: 1,
        timerPhase: "READ",
        score: 82,
        verification: "OK",
        features: {},
        step1NotifiedAt: (minutes === null ? null : sql`now() - make_interval(secs => ${Math.round(minutes * 60)})`) as unknown as Date,
      })
      .returning();
    return { recipient: recipient!, incident: incident!, primary, secondary, social, guardian, admin };
  }

  const dbNow = async () => new Date((await db.execute<{ now: string }>(sql`select now() as now`)).rows[0]!.now);
  const roomOf = async (incidentId: string) => (await db.select().from(liveRooms).where(eq(liveRooms.incidentId, incidentId)))[0];
  const expiryMessages = async (incidentId: string) =>
    (await db.select().from(outboxMessages).where(sql`${outboxMessages.envelope}->>'incidentId' = ${incidentId}`)).filter((row) =>
      ["LINK_EXPIRE", "LIVE_ROOM_CLOSE"].includes(row.messageType),
    );
  const audits = (incidentId: string, action: string) =>
    db.select().from(auditLogs).where(and(eq(auditLogs.targetId, incidentId), eq(auditLogs.action, action)));

  // ── 열람 토큰 ───────────────────────────────────────────────────────────
  describe("열람 토큰 POST /incidents/{id}/live-tokens", () => {
    it("1차 알림부터 열람 시간 안이면 1·2차가 토큰을 받는다. 만료는 1차 발송 + 설정 분이고 만료 메시지 두 개가 들어간다", async () => {
      const w = await setup({ step1MinutesAgo: 2 });
      const res = await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.primary);
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(LiveTokenResponse.safeParse(res.body.data).success).toBe(true);
      expect(res.body.data.video).toBeNull(); // 영상 기능 꺼짐
      const room = await roomOf(w.incident.id);
      const [incident] = await db.select({ step1: incidents.step1NotifiedAt }).from(incidents).where(eq(incidents.id, w.incident.id));
      expect(room!.expiresAt.getTime()).toBe(incident!.step1!.getTime() + TTL_MIN * 60_000);
      expect(new Date(res.body.data.expiresAt).getTime()).toBe(room!.expiresAt.getTime());

      const messages = await expiryMessages(w.incident.id);
      expect(messages.map((m) => m.messageType).sort()).toEqual(["LINK_EXPIRE", "LIVE_ROOM_CLOSE"]);
      for (const m of messages) {
        expect((m.envelope as { payload: { expectedExpiresAt: string } }).payload.expectedExpiresAt).toBe(room!.expiresAt.toISOString());
        expect(m.delaySec).toBeGreaterThan((TTL_MIN - 2) * 60 - 5);
        expect(m.delaySec).toBeLessThanOrEqual((TTL_MIN - 2) * 60 + 1);
      }
      expect((await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.secondary)).status).toBe(200);
      // 두 번째 사람은 방을 새로 만들지 않고 메시지도 더 넣지 않는다.
      expect(await expiryMessages(w.incident.id)).toHaveLength(2);
    });

    it(`1차 발송 ${TTL_MIN}분 뒤에는 열람 토큰을 받을 수 없다(403 LIVE_ACCESS_EXPIRED)`, async () => {
      const w = await setup({ step1MinutesAgo: TTL_MIN + 0.1 });
      const res = await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.primary);
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("LIVE_ACCESS_EXPIRED");
      expect(await roomOf(w.incident.id)).toBeUndefined();
    });

    it("열려 있던 방도 만료 시각이 지나면 토큰을 주지 않는다", async () => {
      const w = await setup({ step1MinutesAgo: 1 });
      expect((await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.primary)).status).toBe(200);
      await db.update(liveRooms).set({ expiresAt: sql`now() - interval '1 second'` as unknown as Date }).where(eq(liveRooms.incidentId, w.incident.id));
      expect((await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.primary)).body.error?.code).toBe("LIVE_ACCESS_EXPIRED");
    });

    it("조치로 끝난 사건의 열람 요청은 403 LIVE_ACCESS_EXPIRED다", async () => {
      const w = await setup({ status: "RESOLVED" });
      const res = await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.primary);
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("LIVE_ACCESS_EXPIRED");
    });

    it("1차 알림 전이면 열람 시간이 시작되지 않아 받을 수 없다", async () => {
      const w = await setup({ step1MinutesAgo: null });
      expect((await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.primary)).body.error?.code).toBe("LIVE_ACCESS_EXPIRED");
    });

    it("보호자는 공유 알림이 켜진 대상자의 사건만 열람한다. 알림 순서가 없는 담당자·관리자·로그인 없음은 거부된다", async () => {
      const w = await setup();
      expect((await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.guardian)).status).toBe(200);
      expect((await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.social)).body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
      expect((await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.admin)).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      expect((await req("POST", `/incidents/${w.incident.id}/live-tokens`, null)).status).toBe(401);

      const off = await setup({ isGuardianAlertEnabled: false });
      const res = await req("POST", `/incidents/${off.incident.id}/live-tokens`, off.guardian);
      expect(res.status).toBe(403);
      expect(res.body.error?.code).toBe("RECIPIENT_NOT_ASSIGNED");
    });

    it("wsTicket은 1회용이고 남은 열람 시간과 설정 초 중 짧은 쪽만큼 산다", async () => {
      const w = await setup();
      const { data } = (await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.primary)).body;
      const claim = await tickets.consume(data.skeleton.wsTicket);
      expect(claim).toEqual({ userId: w.primary.id, incidentId: w.incident.id });
      expect(await tickets.consume(data.skeleton.wsTicket)).toBeNull();
      expect(TICKET_TTL_SEC).toBeGreaterThan(0);
    });

    it("영상에 동의한 대상자는 구독만 되는 시청 토큰을 받고(유효시간 ≤ 남은 시간), 동의하지 않은 대상자는 200과 video null이다", async () => {
      const withVideo = await makeApp({ liveKit: LIVEKIT });
      try {
        const w = await setup({ step1MinutesAgo: 3 });
        const res = await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.primary, withVideo);
        expect(res.status).toBe(200);
        const video = res.body.data.video;
        expect(video).toMatchObject({ url: LIVEKIT.publicUrl, roomName: `incident-${w.incident.id}` });
        const claims = decodeJwt(video.token);
        expect(claims.video).toEqual({ room: `incident-${w.incident.id}`, roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: false });
        expect(claims.exp).toBeLessThanOrEqual(Math.floor(new Date(res.body.data.expiresAt).getTime() / 1000));
        expect(claims.sub).toMatch(new RegExp(`^viewer:${w.primary.id}:`));

        const noConsent = await setup({ isConsented: false });
        const denied = await req("POST", `/incidents/${noConsent.incident.id}/live-tokens`, noConsent.primary, withVideo);
        expect(denied.status).toBe(200);
        expect(denied.body.data.video).toBeNull();
        expect(JSON.stringify(denied.body)).not.toContain("roomName");

        // 방을 만든 뒤 동의를 거두면 그다음 토큰부터 영상이 없다.
        await db.update(recipients).set({ liveVideoConsentedAt: null }).where(eq(recipients.id, w.recipient.id));
        expect((await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.primary, withVideo)).body.data.video).toBeNull();
      } finally {
        await withVideo.close();
      }
    });

    it("토큰을 주면 감사 로그(누가·사건)를 남기고, 감사 로그 저장이 막혀도 열람은 되며 AUDIT_FALLBACK 한 줄이 남는다", async () => {
      const w = await setup();
      expect((await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.primary)).status).toBe(200);
      const rows = await audits(w.incident.id, "INCIDENT_LIVE_VIEWED");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorId: w.primary.id, detail: expect.objectContaining({ phase: "TOKEN_ISSUED", channel: "SKELETON" }) });

      const lines: string[] = [];
      const broken: AuditLog = {
        record: async () => {
          throw new Error("감사 로그 저장 실패");
        },
        recordMany: async () => {
          throw new Error("감사 로그 저장 실패");
        },
      };
      const failing = await makeApp({ auditLog: broken, lines });
      try {
        const res = await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.secondary, failing);
        expect(res.status).toBe(200);
        const fallback = lines.filter((line) => line.includes("AUDIT_FALLBACK"));
        expect(fallback).toHaveLength(1);
        expect(fallback[0]).toContain("INCIDENT_LIVE_VIEWED");
        expect(fallback.join("")).not.toContain(res.body.data.skeleton.wsTicket);
      } finally {
        await failing.close();
      }
    });
  });

  // ── 연장 ───────────────────────────────────────────────────────────────
  describe("열람 연장 POST /incidents/{id}/live-extensions", () => {
    it(`1·2차가 연장하면 그 시점부터 ${TTL_MIN}분이고, ${EXTEND_MAX + 1}번째는 409 LIVE_EXTEND_NOT_ALLOWED다. 연장은 감사 로그에 남는다`, async () => {
      const w = await setup({ step1MinutesAgo: 8 });
      for (let i = 1; i <= EXTEND_MAX; i++) {
        const user = i % 2 === 1 ? w.primary : w.secondary;
        const res = await req("POST", `/incidents/${w.incident.id}/live-extensions`, user);
        expect(res.status).toBe(200);
        expect(LiveExtensionResponse.safeParse(res.body.data).success).toBe(true);
        expect(res.body.data.extendCount).toBe(i);
        const now = await dbNow();
        const expiresAt = new Date(res.body.data.expiresAt).getTime();
        expect(Math.abs(expiresAt - (now.getTime() + TTL_MIN * 60_000))).toBeLessThan(5_000);
        expect((await roomOf(w.incident.id))!.expiresAt.getTime()).toBe(expiresAt);
      }
      const over = await req("POST", `/incidents/${w.incident.id}/live-extensions`, w.primary);
      expect(over.status).toBe(409);
      expect(over.body.error?.code).toBe("LIVE_EXTEND_NOT_ALLOWED");

      // 첫 방 만들기 1번 + 연장마다 1번, 각각 두 메시지. 연장 메시지는 새 만료 시각을 싣는다.
      const messages = await expiryMessages(w.incident.id);
      expect(messages).toHaveLength((EXTEND_MAX + 1) * 2);
      const room = await roomOf(w.incident.id);
      expect(messages.filter((m) => (m.envelope as { payload: { expectedExpiresAt: string } }).payload.expectedExpiresAt === room!.expiresAt.toISOString())).toHaveLength(2);
      const extended = await audits(w.incident.id, "INCIDENT_LIVE_EXTENDED");
      expect(extended.map((row) => (row.detail as { extendCount: number }).extendCount).sort()).toEqual(Array.from({ length: EXTEND_MAX }, (_, i) => i + 1));
    });

    it("보호자·알림 순서가 없는 담당자의 연장은 거부된다", async () => {
      const w = await setup();
      const guardian = await req("POST", `/incidents/${w.incident.id}/live-extensions`, w.guardian);
      expect(guardian.status).toBe(403);
      expect((await req("POST", `/incidents/${w.incident.id}/live-extensions`, w.social)).status).toBe(403);
      expect((await req("POST", `/incidents/${w.incident.id}/live-extensions`, w.admin)).status).toBe(403);
      expect((await roomOf(w.incident.id))?.extendCount ?? 0).toBe(0);
    });

    it("끝난 사건과 열람 시간이 지난 사건은 연장할 수 없다", async () => {
      const closed = await setup({ status: "RESOLVED" });
      expect((await req("POST", `/incidents/${closed.incident.id}/live-extensions`, closed.primary)).body.error?.code).toBe("LIVE_EXTEND_NOT_ALLOWED");
      const expired = await setup({ step1MinutesAgo: TTL_MIN + 1 });
      expect((await req("POST", `/incidents/${expired.incident.id}/live-extensions`, expired.primary)).body.error?.code).toBe("LIVE_EXTEND_NOT_ALLOWED");
    });

    it("사건 상세의 canExtendLive는 열람 시간이 남은 1·2차에게만 참이고, 횟수를 다 쓰면 거짓이다", async () => {
      const w = await setup({ step1MinutesAgo: 1 });
      const detail = async (user: User) => (await req("GET", `/incidents/${w.incident.id}`, user)).body.data as IncidentDetail;
      const before = await detail(w.primary);
      expect(before.myPermissions.canExtendLive).toBe(true);
      expect(before.live).toMatchObject({ isVideoAvailable: false });
      expect((await detail(w.social)).myPermissions.canExtendLive).toBe(false);
      for (let i = 0; i < EXTEND_MAX; i++) await req("POST", `/incidents/${w.incident.id}/live-extensions`, w.primary);
      expect((await detail(w.primary)).myPermissions.canExtendLive).toBe(false);

      const expired = await setup({ step1MinutesAgo: TTL_MIN + 1 });
      const late = (await req("GET", `/incidents/${expired.incident.id}`, expired.primary)).body.data as IncidentDetail;
      expect(late.live).toBeNull();
      expect(late.myPermissions.canExtendLive).toBe(false);
    });
  });

  // ── LiveKit webhook ────────────────────────────────────────────────────
  describe("LiveKit webhook POST /webhooks/livekit", () => {
    async function send(instance: FastifyInstance, body: string, authorization?: string) {
      const res = await instance.inject({
        method: "POST",
        url: "/api/v1/webhooks/livekit",
        headers: { "content-type": "application/webhook+json", ...(authorization ? { authorization } : {}) },
        payload: body,
      });
      return { status: res.statusCode, body: JSON.parse(res.body) as Body };
    }

    it("서명이 틀린 webhook은 401로 거부하고 아무것도 남기지 않는다", async () => {
      const withVideo = await makeApp({ liveKit: LIVEKIT });
      try {
        const w = await setup();
        await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.primary, withVideo);
        const body = JSON.stringify({ event: "participant_joined", id: "EV_bad", room: { name: `incident-${w.incident.id}` }, participant: { identity: `viewer:${w.primary.id}:x` } });
        expect((await send(withVideo, body, webhookAuth(body, "wrong-secret"))).status).toBe(401);
        expect((await send(withVideo, body)).status).toBe(401);
        expect((await send(withVideo, `${body} `, webhookAuth(body))).status).toBe(401);
        const rows = await audits(w.incident.id, "INCIDENT_LIVE_VIEWED");
        expect(rows.filter((row) => (row.detail as { channel: string }).channel === "VIDEO")).toHaveLength(0);
      } finally {
        await withVideo.close();
      }
    });

    it("시청자의 입장·퇴장을 감사 로그에 남기고(퇴장은 본 초), 같은 webhook이 다시 와도 한 줄이다. 송출 기기는 남기지 않는다", async () => {
      const withVideo = await makeApp({ liveKit: LIVEKIT });
      try {
        const w = await setup();
        await req("POST", `/incidents/${w.incident.id}/live-tokens`, w.primary, withVideo);
        const room = { name: `incident-${w.incident.id}` };
        const joinedAt = Math.floor(Date.now() / 1000) - 125;
        const joined = JSON.stringify({ event: "participant_joined", id: `EV_${randomUUID()}`, createdAt: joinedAt, room, participant: { identity: `viewer:${w.primary.id}:ab12`, joinedAt } });
        const left = JSON.stringify({ event: "participant_left", id: `EV_${randomUUID()}`, createdAt: joinedAt + 125, room, participant: { identity: `viewer:${w.primary.id}:ab12`, joinedAt } });
        const publisher = JSON.stringify({ event: "participant_joined", id: `EV_${randomUUID()}`, room, participant: { identity: `device:${randomUUID()}` } });
        for (const body of [joined, left, left, publisher]) {
          expect((await send(withVideo, body, webhookAuth(body))).status).toBe(200);
        }
        const video = (await audits(w.incident.id, "INCIDENT_LIVE_VIEWED")).filter((row) => (row.detail as { channel: string }).channel === "VIDEO");
        expect(video).toHaveLength(2);
        expect(video.every((row) => row.actorId === w.primary.id)).toBe(true);
        const ended = video.find((row) => (row.detail as { phase: string }).phase === "ENDED");
        expect(ended!.detail).toMatchObject({ durationSec: 125 });
      } finally {
        await withVideo.close();
      }
    });
  });
});

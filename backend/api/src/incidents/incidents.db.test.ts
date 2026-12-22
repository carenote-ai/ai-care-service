import { randomBytes, randomUUID } from "node:crypto";
import { GuardianIncidentDetail, IncidentClipsResponse, IncidentDetail, IncidentListItem } from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig, type AuditLog, type Logger } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { clipExpiresAt } from "@ai-care/shared/jobs";
import { buildApp } from "../app.js";

// 이슈 #130 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 조치 API(#108)와 열람 보고(#126)는 아직 없어 `incident_actions` 등 행을 직접 넣어 확인합니다. 시간은 DB 시각(`now()`)에서 분 단위로 뺀 값을 넣고,
// "몇 분 뒤"는 조치 시각을 그만큼 앞으로 당겨 만듭니다. 시간·횟수의 기준은 설정 파일에서 읽습니다. 사람·주소·전화번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const ADDRESS_PLAIN = "가상아파트 비밀동 999호";
const PHONE_PLAIN = "010-9999-8888";
const HEALTH_PLAIN = "가상 기저질환 메모 당뇨";
const LIVING_PLAIN = "가상 생활환경 메모";

const AFTER_CLOSE = config.incident.contact_view_after_close_min;
const EXTEND_MIN = config.incident.contact_view_extend_min;
const STALE_SEC = config.alert.stale_message_min * 60;
const EXTEND_MAX = config.incident.contact_view_extend_max_count;
const REOPEN = config.incident.reopen_window_min;

const { agencies, auditLogs, devices, emergencyCalls, guardians, incidentActions, incidentClips, incidentDevices, incidentEvents, incidents, notificationEvents, notifications, recipientAssignments, recipients, reports, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type IncidentInsert = typeof incidents.$inferInsert;

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
  meta?: { nextCursor?: string | null; traceId: string };
}

const minutesAgo = (minutes: number) => sql`now() - make_interval(secs => ${Math.round(minutes * 60)})`;

describe.skipIf(!TEST_DB_URL)("사건 조회·열람 권한·열람 연장 (#130)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  const logLines: string[] = [];
  const updated = vi.fn(async () => undefined);
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });

  function logger(lines: string[]): Logger {
    return createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) });
  }

  async function makeApp(extra: { auditLog?: AuditLog; lines?: string[]; cipher?: typeof cipher } = {}) {
    return buildApp({
      logger: logger(extra.lines ?? logLines),
      checkDatabase: async () => undefined,
      incidents: { db, config, jwtSecret: SECRET, cipher: extra.cipher ?? cipher, logger: logger(extra.lines ?? logLines), auditLog: extra.auditLog, incidentUpdated: updated },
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
    // 정리 때 `DROP DATABASE … WITH (FORCE)`가 닫히는 중인 연결을 끊어도 시험이 실패하지 않게 합니다(#812).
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
  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: `가상${role}${randomBytes(2).toString("hex")}`,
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
  const asToken = (user: User) => tokenOf(user.id, user.role);

  async function req(method: "GET" | "POST", url: string, token: string | null, instance: FastifyInstance = app) {
    const res = await instance.inject({ method, url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body };
  }

  async function makeRecipient(options: { addressEnc?: string } = {}) {
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(3).toString("hex").toUpperCase()}`,
        name: "가상대상자",
        birthDate: "1945-03-02",
        gender: "여",
        addressRegion: "가상시 가상구 가상동",
        addressDetailEnc: options.addressEnc ?? (await cipher.encrypt("address", ADDRESS_PLAIN)),
        phoneEnc: await cipher.encrypt("phone", PHONE_PLAIN),
        agencyId,
        careGroup: "INTENSIVE",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: await cipher.encrypt("contact", JSON.stringify([{ name: "가상보호자", relationship: "자녀", phone: "010-7777-6666" }])),
        livingNotes: LIVING_PLAIN,
        healthNotesEnc: await cipher.encrypt("health", HEALTH_PLAIN),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: true,
        status: "ACTIVE",
      })
      .returning();
    return row!;
  }

  /** 1차·2차·알림 순서 없는 사회복지사가 배정된 대상자와 배정되지 않은 담당자 */
  async function setup(options: { addressEnc?: string } = {}) {
    const recipient = await makeRecipient(options);
    const primary = await makeUser("CARE_WORKER");
    const secondary = await makeUser("CARE_WORKER");
    const social = await makeUser("SOCIAL_WORKER");
    const outsider = await makeUser("CARE_WORKER");
    await db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: primary.id, alertPriority: 1 },
      { recipientId: recipient.id, userId: secondary.id, alertPriority: 2 },
      { recipientId: recipient.id, userId: social.id, alertPriority: null },
    ]);
    const [camera] = await db
      .insert(devices)
      .values({ recipientId: recipient.id, location: "LIVING_ROOM", label: "거실", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" })
      .returning();
    return { recipient, primary, secondary, social, outsider, camera: camera! };
  }

  async function makeIncident(recipientId: string, cameraId: string | null, overrides: Partial<IncidentInsert> = {}) {
    const [row] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261208-${randomBytes(4).toString("hex")}`,
        recipientId,
        type: "FALL",
        // 같은 대상자에 `NOTIFYING_1ST`·`NOTIFYING_2ND` 사건은 하나뿐이라(부분 유일 색인) 기본을 `ESCALATED_119`로 둡니다. 진행 중인 사건으로 같은 규칙을 받습니다.
        status: "ESCALATED_119",
        escalationMode: "CHAIN",
        isTest: false,
        traceId: randomUUID(),
        sourceEventId: randomUUID(),
        detectedAt: sql`now() - interval '2 minutes'` as unknown as Date,
        receivedAt: new Date(),
        currentStep: 1,
        timerPhase: "READ",
        score: 82,
        verification: "OK",
        features: { hipDropSpeed: 1.8, torsoAngleChangeDeg: 78 },
        ...overrides,
      })
      .returning();
    if (cameraId) {
      await db.insert(incidentDevices).values({ incidentId: row!.id, deviceId: cameraId, eventId: randomUUID(), eventType: "FALL", detectedAt: row!.detectedAt });
    }
    return row!;
  }

  /** 알림 한 건을 행으로 직접 넣습니다(체인 발송은 워커가 하는 일). `secondsAgo`초 전에 만든 것으로 둡니다. */
  async function makeNotification(
    incidentId: string,
    userId: string,
    options: { step?: 1 | 2 | null; type?: (typeof notifications.$inferInsert)["type"]; channel?: "EMERGENCY" | "GENERAL"; secondsAgo?: number } = {},
  ) {
    const [row] = await db
      .insert(notifications)
      .values({
        userId,
        incidentId,
        type: options.type ?? "INCIDENT_STEP",
        channel: options.channel ?? "EMERGENCY",
        step: options.step === undefined ? 1 : options.step,
        status: "SENT",
        title: "가상 긴급 알림",
        body: "가상 본문",
        createdAt: sql`now() - make_interval(secs => ${options.secondsAgo ?? 0})` as unknown as Date,
      })
      .returning();
    return row!;
  }

  /** 조치 기록(#108이 하는 일을 행으로 직접 넣음). `minutesAgo`분 전에 조치했고 사건은 그때 끝났습니다. */
  async function closeBy(incidentId: string, userId: string, actionType: "ON_SITE" | "FALSE_ALARM" | "CALL_119", minutes: number) {
    await db.insert(incidentActions).values({
      incidentId,
      userId,
      actionType,
      closeMethod: actionType === "CALL_119" ? "CALL_119" : actionType === "FALSE_ALARM" ? "SCREEN_ONLY" : "VISIT",
      clientRequestId: randomUUID(),
      actedAt: minutesAgo(minutes) as unknown as Date,
    });
    await db
      .update(incidents)
      .set({ status: actionType === "FALSE_ALARM" ? "DISMISSED" : "RESOLVED", closedAt: minutesAgo(minutes) as unknown as Date, closedBy: userId, closeMethod: actionType === "CALL_119" ? "CALL_119" : "VISIT", timerPhase: null, timerDueAt: null })
      .where(eq(incidents.id, incidentId));
  }

  /** 시간이 `minutes`분 더 흐른 것처럼 조치·종료·연장 시각을 앞으로 당깁니다. */
  async function rewind(incidentId: string, minutes: number) {
    await db.execute(sql`UPDATE incident_actions SET acted_at = acted_at - make_interval(secs => ${minutes * 60}) WHERE incident_id = ${incidentId}`);
    await db.execute(
      sql`UPDATE incidents SET closed_at = closed_at - make_interval(secs => ${minutes * 60}), contact_view_until = contact_view_until - make_interval(secs => ${minutes * 60}) WHERE id = ${incidentId}`,
    );
  }

  const actedAtOf = async (incidentId: string) => {
    const [row] = await db.select({ at: incidentActions.actedAt }).from(incidentActions).where(eq(incidentActions.incidentId, incidentId)).orderBy(incidentActions.actedAt).limit(1);
    return row!.at;
  };

  const detail = (incidentId: string, user: User) => req("GET", `/incidents/${incidentId}`, asToken(user));
  const extend = (incidentId: string, user: User) => req("POST", `/incidents/${incidentId}/contact-view-extensions`, asToken(user));
  const hasAddress = (body: Body) => body.data?.recipient && ("addressDetail" in body.data.recipient || "phone" in body.data.recipient || "addressError" in body.data.recipient);
  const auditRows = (incidentId: string, action: string) =>
    db.select().from(auditLogs).where(and(eq(auditLogs.targetId, incidentId), eq(auditLogs.action, action as never)));

  // ── 접근 ───────────────────────────────────────────────────────────────
  describe("접근 권한", () => {
    it("배정되지 않은 담당자가 상세·좌표·연장을 부르면 403이고, 목록에도 나오지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      for (const res of [
        await detail(incident.id, s.outsider),
        await req("GET", `/incidents/${incident.id}/clips`, asToken(s.outsider)),
        await extend(incident.id, s.outsider),
      ]) {
        expect(res.status, res.raw).toBe(404);
        expect(res.body.error?.code).toBe("RESOURCE_NOT_FOUND");
        expect(res.raw).not.toContain(ADDRESS_PLAIN);
      }
      const list = await req("GET", "/incidents?limit=100", asToken(s.outsider));
      expect(list.status).toBe(200);
      expect(list.body.data).toEqual([]);
      expect(await auditRows(incident.id, "INCIDENT_ADDRESS_VIEWED")).toHaveLength(0);
    });

    it("없는 사건은 404, 토큰이 없으면 401. 보호자는 목록·연장, 관리자는 상세·연장이 403 AUTH_ROLE_FORBIDDEN (목록은 관리자 #137, 상세는 보호자 #102에게 열림)", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      expect((await detail(randomUUID(), s.primary)).status).toBe(404);
      expect((await req("GET", `/incidents/${incident.id}`, null)).status).toBe(401);
      expect((await req("GET", `/incidents/not-a-uuid`, asToken(s.primary))).status).toBe(400);
      for (const role of ["GUARDIAN", "ADMIN"] as const) {
        const user = await makeUser(role);
        // 관리자의 목록(`AD-060`)은 #137이 열었습니다(`admin-history.db.test.ts`). 상세와 열람 연장은 그대로 담당자만입니다.
        const list = role === "ADMIN" ? [] : [await req("GET", "/incidents", asToken(user))];
        const details = role === "ADMIN" ? [await detail(incident.id, user)] : [];
        for (const res of [...details, ...list, await extend(incident.id, user)]) {
          expect(res.status, `${role} ${res.raw}`).toBe(403);
          expect(res.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
        }
      }
    });
  });

  // ── 보호자용 사건 공유 (GD-020, #102) ─────────────────────────────────
  describe("보호자용 사건 상세", () => {
    async function withGuardian(options: { alert?: boolean; overrides?: Partial<IncidentInsert> } = {}) {
      const s = await setup();
      if (options.alert === false) {
        await db.update(recipients).set({ isGuardianAlertEnabled: false }).where(eq(recipients.id, s.recipient.id));
      }
      const guardian = await makeUser("GUARDIAN");
      await db.insert(guardians).values({ recipientId: s.recipient.id, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
      const incident = await makeIncident(s.recipient.id, s.camera.id, { status: "NOTIFYING_1ST", ...options.overrides });
      return { ...s, guardian, incident };
    }

    const emergencyCallOf = (incidentId: string, trigger: "NO_RESPONSE" | "MANUAL", values: { acceptedAt?: Date; result?: string } = {}) =>
      db.insert(emergencyCalls).values({ incidentId, trigger, payloadEnc: "test-only", ...values });

    it("점수·감지 근거·주소·전화번호·카메라·좌표·담당자 이름이 응답에 없다", async () => {
      const w = await withGuardian();
      await makeNotification(w.incident.id, w.primary.id);
      const res = await detail(w.incident.id, w.guardian);
      expect(res.status, res.raw).toBe(200);
      expect(Object.keys(res.body.data).sort()).toEqual(
        ["detectedAt", "emergencyCall", "id", "isClosed", "isFalseAlarm", "isNoResponse", "isTest", "recipient", "staff", "status", "type"].sort(),
      );
      expect(Object.keys(res.body.data.recipient).sort()).toEqual(["id", "name"]);
      expect(GuardianIncidentDetail.safeParse(res.body.data).success).toBe(true);
      for (const secret of [ADDRESS_PLAIN, PHONE_PLAIN, HEALTH_PLAIN, LIVING_PLAIN, "hipDropSpeed", w.primary.name]) {
        expect(res.raw).not.toContain(secret);
      }
      expect(res.body.data.staff).toEqual({ isNotified: true, isAcknowledged: false, action: null });
      expect(res.body.data).toMatchObject({ isNoResponse: false, emergencyCall: null, isClosed: false, isFalseAlarm: false });
    });

    it("섀도 판정 행이 있어도 담당자·보호자·관리자의 어떤 응답에도 판정 값이 없고, 있는 사건과 없는 사건의 응답이 같다 (#203)", async () => {
      const withRow = await withGuardian();
      const without = await withGuardian();
      await db.insert(schema.shadowPredictions).values({
        incidentId: withRow.incident.id,
        modelName: "fall-filter-xyz",
        modelVersion: "v-xyz",
        fallProb: 0.8731,
        predictedFall: true,
        predictedAt: new Date(),
      });
      await db.insert(incidentClips).values({ incidentId: withRow.incident.id, deviceId: withRow.camera.id, fps: 15, startAt: new Date(), frames: [], schemaVersion: 2 });
      const admin = await makeUser("ADMIN");
      const leaks = ["fall_prob", "fallProb", "predicted_fall", "predictedFall", "shadow", "fall-filter-xyz", "v-xyz", "0.8731"];
      const calls: [string, User][] = [
        [`/incidents/${withRow.incident.id}`, withRow.guardian],
        [`/incidents/${withRow.incident.id}`, withRow.primary],
        [`/incidents/${withRow.incident.id}`, withRow.social],
        [`/incidents/${withRow.incident.id}/clips`, withRow.primary],
        [`/incidents?recipientId=${withRow.recipient.id}&limit=100`, withRow.primary],
        [`/incidents?limit=100`, withRow.guardian],
        [`/incidents?limit=100`, admin],
      ];
      for (const [url, user] of calls) {
        const res = await req("GET", url, asToken(user));
        for (const leak of leaks) expect(res.raw, `${url} ${user.role} ${leak}`).not.toContain(leak);
      }
      // 판정 행이 있는 사건과 없는 사건의 상세 모양과 알림·체인 값이 같습니다(식별자·시각·이름 같은 사건마다 다른 값만 뺌).
      const shape = (v: unknown): unknown => (Array.isArray(v) ? v.map(shape) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x)])) : typeof v);
      const a = await detail(withRow.incident.id, withRow.primary);
      const b = await detail(without.incident.id, without.primary);
      expect(a.status).toBe(200);
      expect(shape(a.body.data)).toEqual(shape(b.body.data));
      expect(a.body.data).toMatchObject({ status: b.body.data.status });
    });

    it("담당자가 알림을 열면 확인한 것으로, 조치하면 조치 결과와 종료로 보인다", async () => {
      const w = await withGuardian();
      const notification = await makeNotification(w.incident.id, w.primary.id);
      await db.update(notifications).set({ status: "READ" }).where(eq(notifications.id, notification.id));
      expect((await detail(w.incident.id, w.guardian)).body.data.staff).toMatchObject({ isAcknowledged: true, action: null });

      await closeBy(w.incident.id, w.primary.id, "FALSE_ALARM", 1);
      const closed = (await detail(w.incident.id, w.guardian)).body.data;
      expect(closed.staff.action.actionType).toBe("FALSE_ALARM");
      expect(closed).toMatchObject({ isClosed: true, isFalseAlarm: true });
    });

    it("1·2차 무응답으로 119에 넘어간 사건은 접수 결과가 들어 있다", async () => {
      const w = await withGuardian({ overrides: { status: "ESCALATED_119", currentStep: 2 } });
      await emergencyCallOf(w.incident.id, "NO_RESPONSE");
      expect((await detail(w.incident.id, w.guardian)).body.data).toMatchObject({ isNoResponse: true, emergencyCall: { result: "PENDING" } });

      await db.update(emergencyCalls).set({ result: "FAILED:TIMEOUT" }).where(eq(emergencyCalls.incidentId, w.incident.id));
      expect((await detail(w.incident.id, w.guardian)).body.data.emergencyCall).toEqual({ result: "FAILED" });

      await db.update(emergencyCalls).set({ result: null, acceptedAt: new Date() }).where(eq(emergencyCalls.incidentId, w.incident.id));
      expect((await detail(w.incident.id, w.guardian)).body.data.emergencyCall).toEqual({ result: "ACCEPTED" });
    });

    it("담당자가 119를 직접 신고하면 무응답으로 보이지 않는다", async () => {
      const w = await withGuardian();
      await closeBy(w.incident.id, w.primary.id, "CALL_119", 1);
      await emergencyCallOf(w.incident.id, "MANUAL", { acceptedAt: new Date() });
      expect((await detail(w.incident.id, w.guardian)).body.data).toMatchObject({ isNoResponse: false, emergencyCall: { result: "ACCEPTED" }, isFalseAlarm: false });
    });

    it("공유 알림이 꺼진 대상자, 연결되지 않은 보호자, 해제된 보호자는 403이다", async () => {
      const off = await withGuardian({ alert: false });
      const on = await withGuardian();
      const unlinked = await withGuardian();
      await db.update(guardians).set({ unlinkedAt: new Date() }).where(eq(guardians.userId, unlinked.guardian.id));
      for (const [incidentId, user] of [
        [off.incident.id, off.guardian],
        [on.incident.id, off.guardian],
        [unlinked.incident.id, unlinked.guardian],
      ] as const) {
        const res = await detail(incidentId, user);
        expect(res.status, res.raw).toBe(404);
        expect(res.body.error?.code).toBe("RESOURCE_NOT_FOUND");
        expect(res.raw).not.toContain("가상대상자");
      }
    });
  });

  // ── 상세: 진행 중 ───────────────────────────────────────────────────────
  describe("진행 중인 사건의 상세", () => {
    it("배정된 담당자는 주소·전화번호와 myPermissions를 받고 감사 로그가 한 줄 남는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id, { status: "NOTIFYING_1ST" });
      const res = await detail(incident.id, s.primary);
      expect(res.status, res.raw).toBe(200);
      expect(IncidentDetail.safeParse(res.body.data).success).toBe(true);
      expect(res.body.data.recipient).toMatchObject({ id: s.recipient.id, name: "가상대상자", age: expect.any(Number), addressDetail: ADDRESS_PLAIN, phone: PHONE_PLAIN, addressError: false });
      expect(res.body.data.myPermissions).toEqual({ canAct: true, canExtendLive: false, view: "RESPONSE", contactViewUntil: null, canExtendContactView: false, call119Until: null, reopenUntil: null });
      expect(res.body.data.cameras).toEqual([{ deviceId: s.camera.id, label: "거실", location: "LIVING_ROOM", isTracking: true }]);
      expect(res.body.data.assignees.map((a: { order: number }) => a.order)).toEqual([1, 2]);
      expect(res.body.data.detection).toMatchObject({ score: 82, verification: "OK", features: { hipDropSpeed: 1.8, torsoAngleChangeDeg: 78 } });
      expect(res.body.data.chain).toMatchObject({ step: 1, timer: "READ", observation: { isRealtimeOk: true, postureSummary: null } });
      expect(res.body.data).toMatchObject({ emergencyCall: null, lateBySec: null, resumedAt: null, close: null, action: null, report: null, lying: null });
      const rows = await auditRows(incident.id, "INCIDENT_ADDRESS_VIEWED");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorId: s.primary.id, targetType: "INCIDENT", result: "SUCCESS", traceId: res.body.meta?.traceId });
      expect(JSON.stringify(rows[0]!.detail)).not.toContain(ADDRESS_PLAIN);
    });

    it("감지 폰의 자세 요약을 받은 지 40초 안이면 실시간 연결 끊김과 요약을 보이고, 넘으면 보이지 않는다 (F-ESC-11, #177)", async () => {
      const s = await setup();
      const stale = config.alert.recheck_summary_stale_sec;
      const fresh = await makeIncident(s.recipient.id, s.camera.id, { status: "NOTIFYING_1ST", postureSummary: "LYING", postureSummaryAt: new Date(Date.now() - 5_000) });
      expect((await detail(fresh.id, s.primary)).body.data.chain.observation).toEqual({ isRealtimeOk: false, postureSummary: "LYING" });
      await db.update(incidents).set({ postureSummaryAt: new Date(Date.now() - (stale + 5) * 1000) }).where(eq(incidents.id, fresh.id));
      expect((await detail(fresh.id, s.primary)).body.data.chain.observation).toEqual({ isRealtimeOk: true, postureSummary: null });
    });

    it("1·2차가 아닌 배정 담당자는 주소를 받지만 canAct가 거짓이고 1·2차 이름을 받는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      const res = await detail(incident.id, s.social);
      expect(res.status).toBe(200);
      expect(res.body.data.myPermissions).toMatchObject({ canAct: false, view: "RESPONSE" });
      expect(res.body.data.recipient.addressDetail).toBe(ADDRESS_PLAIN);
      expect(res.body.data.assignees).toEqual([
        { order: 1, name: s.primary.name },
        { order: 2, name: s.secondary.name },
      ]);
    });

    it("주소를 풀지 못하면 addressDetail은 null이고 addressError가 참이며 전화번호는 그대로 준다", async () => {
      const s = await setup({ addressEnc: "local:v1:깨진값" });
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      const res = await detail(incident.id, s.primary);
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data.recipient).toMatchObject({ addressDetail: null, addressError: true, phone: PHONE_PLAIN });
    });

    it("도움 요청 사건은 점수가 null이고, 카메라가 여러 대이면 가장 최근에 감지한 카메라만 isTracking이다", async () => {
      const s = await setup();
      const [second] = await db
        .insert(devices)
        .values({ recipientId: s.recipient.id, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" })
        .returning();
      const incident = await makeIncident(s.recipient.id, s.camera.id, { type: "HELP_REQUEST", detectedAt: minutesAgo(5) as unknown as Date });
      await db.insert(incidentDevices).values({ incidentId: incident.id, deviceId: second!.id, eventId: randomUUID(), eventType: "FALL", detectedAt: new Date() });
      const res = await detail(incident.id, s.primary);
      expect(res.body.data.detection.score).toBeNull();
      expect(res.body.data.cameras.map((c: { label: string; isTracking: boolean }) => [c.label, c.isTracking])).toEqual([
        ["안방", true],
        ["거실", false],
      ]);
    });

    it("제때 온 기록으로 저장된 늦음 값(0 포함)은 lateBySec null로, 기준(alert.stale_message_min)을 넘긴 값만 그대로 준다", async () => {
      const cases: Array<[number | null, number | null]> = [
        [null, null],
        [0, null],
        [2, null],
        [STALE_SEC, null],
        [STALE_SEC + 1, STALE_SEC + 1],
      ];
      for (const [stored, expected] of cases) {
        // 한 대상자에게 진행 중인 사건은 하나뿐이라 값마다 대상자를 새로 만듭니다.
        const s = await setup();
        const incident = await makeIncident(s.recipient.id, s.camera.id, { status: "NOTIFYING_1ST", lateBySec: stored });
        const res = await detail(incident.id, s.primary);
        expect(res.status, res.raw).toBe(200);
        expect(IncidentDetail.safeParse(res.body.data).success).toBe(true);
        expect(res.body.data.lateBySec, `저장 ${stored}`).toBe(expected);
      }
    });

    it("늦게 온 기록·복구 뒤 이어 간 사건·119 접수·누움 기준·보호자 열람·보고서를 띠 표시 값으로 준다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id, {
        type: "LYING_LONG",
        status: "ESCALATED_119",
        lateBySec: STALE_SEC + 130,
        features: { lyingRule: "FLOOR", lyingSince: "2026-12-08T14:00:00+09:00", stillSec: 600 },
        postureSummary: "LYING",
        postureSummaryAt: new Date(),
      });
      await db.insert(incidentEvents).values({ incidentId: incident.id, kind: "RESUMED", occurredAt: new Date("2026-12-08T05:10:00Z") });
      await db.insert(emergencyCalls).values({ incidentId: incident.id, trigger: "NO_RESPONSE", payloadEnc: await cipher.encrypt("emergency_call", "{}"), acceptedAt: new Date("2026-12-08T05:20:00Z") });
      await db.insert(reports).values({ type: "INCIDENT", recipientId: s.recipient.id, incidentId: incident.id, status: "PENDING_REVIEW", isTest: false });
      const res = await detail(incident.id, s.primary);
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toMatchObject({
        lateBySec: STALE_SEC + 130,
        resumedAt: "2026-12-08T05:10:00.000Z",
        emergencyCall: { trigger: "NO_RESPONSE", isAccepted: true, acceptedAt: "2026-12-08T05:20:00.000Z" },
        lying: { rule: "FLOOR", since: "2026-12-08T05:00:00.000Z" },
        report: { status: "PENDING_REVIEW" },
        chain: { observation: { isRealtimeOk: false, postureSummary: "LYING" } },
      });
      expect(res.body.data.detection.features).toEqual({ stillSec: 600 });
      expect(IncidentDetail.safeParse(res.body.data).success).toBe(true);
    });
  });

  // ── 상세: 끝난 사건 (대응 중) ───────────────────────────────────────────
  describe("현장 대응·119로 끝난 사건", () => {
    it.each(["ON_SITE", "CALL_119"] as const)("%s: 59분 뒤에는 1·2차에게 주소가 있고 canAct가 참이며 contactViewUntil에 마지막 시각이 있다", async (actionType) => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(incident.id, s.primary.id, actionType, AFTER_CLOSE - 1);
      const acted = await actedAtOf(incident.id);
      for (const user of [s.primary, s.secondary]) {
        const res = await detail(incident.id, user);
        expect(res.status, res.raw).toBe(200);
        expect(res.body.data.recipient).toMatchObject({ addressDetail: ADDRESS_PLAIN, phone: PHONE_PLAIN });
        expect(res.body.data.myPermissions).toMatchObject({ canAct: true, view: "RESPONSE", call119Until: null });
        expect(res.body.data.myPermissions.contactViewUntil).toBe(new Date(acted.getTime() + AFTER_CLOSE * 60_000).toISOString());
        expect(res.body.data.action).toMatchObject({ actionType, actedBy: s.primary.id, actedByName: s.primary.name });
        expect(res.body.data.close).toMatchObject({ closedBy: s.primary.id });
        expect(IncidentDetail.safeParse(res.body.data).success).toBe(true);
      }
    });

    it("자동 119 뒤 현장 대응으로 끝나도 상세와 목록에 119 접수 사유와 접수 여부가 남는다(#374)", async () => {
      const s = await setup();
      const escalated = await makeIncident(s.recipient.id, s.camera.id, { status: "ESCALATED_119" });
      await db.insert(emergencyCalls).values({ incidentId: escalated.id, trigger: "NO_RESPONSE", payloadEnc: await cipher.encrypt("emergency_call", "{}"), acceptedAt: new Date("2026-12-08T05:20:00Z") });
      await closeBy(escalated.id, s.primary.id, "ON_SITE", 1);
      const manual = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(manual.id, s.primary.id, "CALL_119", 2);
      await db.insert(emergencyCalls).values({ incidentId: manual.id, trigger: "MANUAL", payloadEnc: await cipher.encrypt("emergency_call", "{}") });
      const plain = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(plain.id, s.primary.id, "ON_SITE", 3);

      const res = await detail(escalated.id, s.primary);
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toMatchObject({ status: "RESOLVED", action: { actionType: "ON_SITE" }, emergencyCall: { trigger: "NO_RESPONSE", isAccepted: true, acceptedAt: "2026-12-08T05:20:00.000Z" } });
      expect(IncidentDetail.safeParse(res.body.data).success).toBe(true);

      const list = await req("GET", "/incidents?limit=100", asToken(s.primary));
      expect(list.status, list.raw).toBe(200);
      const byId = new Map((list.body.data as Array<{ id: string; emergencyCall: unknown }>).map((item) => [item.id, item]));
      expect(byId.get(escalated.id)?.emergencyCall).toEqual({ trigger: "NO_RESPONSE", isAccepted: true });
      expect(byId.get(manual.id)?.emergencyCall).toEqual({ trigger: "MANUAL", isAccepted: false });
      expect(byId.get(plain.id)?.emergencyCall).toBeNull();
      for (const item of list.body.data) {
        expect(IncidentListItem.safeParse(item).success).toBe(true);
      }
    });

    it("61분 뒤에는 view가 RECORD이고 canAct가 거짓이며 응답에 상세 주소와 전화번호가 없다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(incident.id, s.primary.id, "ON_SITE", AFTER_CLOSE + 1);
      for (const user of [s.primary, s.secondary, s.social]) {
        const res = await detail(incident.id, user);
        expect(res.status).toBe(200);
        expect(res.body.data.myPermissions).toEqual({ canAct: false, canExtendLive: false, view: "RECORD", contactViewUntil: null, canExtendContactView: false, call119Until: null, reopenUntil: null });
        expect(hasAddress(res.body)).toBeFalsy();
        expect(res.raw).not.toContain(ADDRESS_PLAIN);
        expect(res.raw).not.toContain(PHONE_PLAIN);
        expect(res.raw).not.toContain("addressDetail");
      }
    });

    it("1·2차가 아닌 배정 담당자는 끝난 직후에도 바로 사건 기록이다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(incident.id, s.primary.id, "ON_SITE", 1);
      const res = await detail(incident.id, s.social);
      expect(res.body.data.myPermissions).toMatchObject({ view: "RECORD", canAct: false, contactViewUntil: null });
      expect(hasAddress(res.body)).toBeFalsy();
    });

    it("주소가 열리는 응답마다 감사 로그가 한 줄 남고, 닫힌 응답은 남기지 않는다", async () => {
      const s = await setup();
      const open = await makeIncident(s.recipient.id, s.camera.id);
      const closed = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(closed.id, s.primary.id, "ON_SITE", AFTER_CLOSE + 5);
      await detail(open.id, s.primary);
      await detail(open.id, s.secondary);
      await detail(closed.id, s.primary);
      expect(await auditRows(open.id, "INCIDENT_ADDRESS_VIEWED")).toHaveLength(2);
      expect(await auditRows(closed.id, "INCIDENT_ADDRESS_VIEWED")).toHaveLength(0);
    });
  });

  describe("오탐으로 끝난 사건", () => {
    it("바로 주소가 없다. 다른 1·2차에게는 reopen 시간 동안 119 신고를 위한 canAct와 call119Until이 있다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(incident.id, s.primary.id, "FALSE_ALARM", 1);
      const acted = await actedAtOf(incident.id);
      const mine = await detail(incident.id, s.primary);
      // 오탐을 누른 본인은 119 신고 대신 "오탐 취소"(F-INC-09, #179)의 마지막 시각만 받습니다.
      const reopenUntil = new Date(acted.getTime() + REOPEN * 60_000).toISOString();
      expect(mine.body.data.myPermissions).toEqual({ canAct: false, canExtendLive: false, view: "RECORD", contactViewUntil: null, canExtendContactView: false, call119Until: null, reopenUntil });
      expect(hasAddress(mine.body)).toBeFalsy();
      const other = await detail(incident.id, s.secondary);
      expect(other.body.data.myPermissions).toMatchObject({ view: "RECORD", canAct: true, contactViewUntil: null });
      expect(other.body.data.myPermissions.call119Until).toBe(new Date(acted.getTime() + REOPEN * 60_000).toISOString());
      expect(hasAddress(other.body)).toBeFalsy();
      expect(other.raw).not.toContain(ADDRESS_PLAIN);
    });

    it("reopen 시간이 지나면 다른 1·2차도 call119Until이 없고 canAct가 거짓이다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(incident.id, s.primary.id, "FALSE_ALARM", REOPEN + 1);
      const other = await detail(incident.id, s.secondary);
      expect(other.body.data.myPermissions).toMatchObject({ canAct: false, call119Until: null, reopenUntil: null });
    });
  });

  // ── 열람 연장 ────────────────────────────────────────────────────────────
  describe("조치 뒤 열람 연장", () => {
    it("조치한 본인이 끝나기 10분 전에 한 번 연장하면 80분 뒤에도 주소가 있고, 다른 1·2차는 61분 뒤에 주소가 없다", async () => {
      updated.mockClear();
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(incident.id, s.primary.id, "ON_SITE", AFTER_CLOSE - 5);
      const acted = await actedAtOf(incident.id);

      const res = await extend(incident.id, s.primary);
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toEqual({ contactViewUntil: new Date(acted.getTime() + (AFTER_CLOSE + EXTEND_MIN) * 60_000).toISOString(), extendCount: 1 });
      expect(updated).toHaveBeenCalledTimes(1);
      expect(updated).toHaveBeenCalledWith(expect.objectContaining({ incidentId: incident.id, recipientId: s.recipient.id, status: "RESOLVED", isNew: false, traceId: res.body.meta?.traceId }));

      // 조치한 지 80분이 된 시점
      await rewind(incident.id, 80 - (AFTER_CLOSE - 5));
      const mine = await detail(incident.id, s.primary);
      expect(mine.body.data.recipient).toMatchObject({ addressDetail: ADDRESS_PLAIN, phone: PHONE_PLAIN });
      expect(mine.body.data.myPermissions).toMatchObject({ view: "RESPONSE", canAct: true });
      expect(mine.body.data.myPermissions.contactViewUntil).toBe(new Date(acted.getTime() - (80 - (AFTER_CLOSE - 5)) * 60_000 + (AFTER_CLOSE + EXTEND_MIN) * 60_000).toISOString());
      const other = await detail(incident.id, s.secondary);
      expect(other.body.data.myPermissions).toMatchObject({ view: "RECORD", canAct: false, contactViewUntil: null });
      expect(hasAddress(other.body)).toBeFalsy();
    });

    it("연장은 감사 로그(CONTACT_VIEW_EXTENDED)와 사건 이력에 남는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(incident.id, s.primary.id, "CALL_119", AFTER_CLOSE - 3);
      const res = await extend(incident.id, s.primary);
      expect(res.status, res.raw).toBe(200);
      const rows = await auditRows(incident.id, "CONTACT_VIEW_EXTENDED");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ actorId: s.primary.id, targetType: "INCIDENT", result: "SUCCESS", traceId: res.body.meta?.traceId });
      expect(rows[0]!.detail).toMatchObject({ extendCount: 1, extendMin: EXTEND_MIN });
      const events = await db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incident.id), eq(incidentEvents.kind, "CONTACT_VIEW_EXTENDED")));
      expect(events).toHaveLength(1);
      const [row] = await db.select().from(incidents).where(eq(incidents.id, incident.id));
      expect(row).toMatchObject({ contactViewExtendCount: 1, contactViewExtendedBy: s.primary.id });
    });

    it(`설정한 횟수(${EXTEND_MAX}번)까지만 연장하고 그다음은 409다`, async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(incident.id, s.primary.id, "ON_SITE", AFTER_CLOSE - 5);
      let end = AFTER_CLOSE;
      let now = AFTER_CLOSE - 5;
      for (let n = 1; n <= EXTEND_MAX; n += 1) {
        const res = await extend(incident.id, s.primary);
        expect(res.status, `${n}번째 ${res.raw}`).toBe(200);
        expect(res.body.data.extendCount).toBe(n);
        end += EXTEND_MIN;
        // 다음 연장을 받을 수 있는 시점(끝나기 5분 전)까지 시간을 보냅니다.
        const next = end - 5;
        await rewind(incident.id, next - now);
        now = next;
      }
      const over = await extend(incident.id, s.primary);
      expect(over.status, over.raw).toBe(409);
      expect(over.body.error?.code).toBe("CONTACT_VIEW_EXTEND_NOT_ALLOWED");
      expect(over.body.error?.message).toMatch(/[가-힣]/);
      const [row] = await db.select().from(incidents).where(eq(incidents.id, incident.id));
      expect(row?.contactViewExtendCount).toBe(EXTEND_MAX);
    });

    it("조치하지 않은 사람(다른 1·2차, 사회복지사), 끝난 뒤, 끝나기 10분보다 이른 요청은 409다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(incident.id, s.primary.id, "ON_SITE", AFTER_CLOSE - 5);
      for (const user of [s.secondary, s.social]) {
        const res = await extend(incident.id, user);
        expect(res.status, res.raw).toBe(409);
        expect(res.body.error?.code).toBe("CONTACT_VIEW_EXTEND_NOT_ALLOWED");
      }
      // 너무 이른 요청
      const early = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(early.id, s.primary.id, "ON_SITE", 10);
      expect((await extend(early.id, s.primary)).status).toBe(409);
      // 끝난 뒤
      const ended = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(ended.id, s.primary.id, "ON_SITE", AFTER_CLOSE + 1);
      expect((await extend(ended.id, s.primary)).status).toBe(409);
      // 진행 중·오탐으로 끝난 사건
      const open = await makeIncident(s.recipient.id, s.camera.id);
      expect((await extend(open.id, s.primary)).status).toBe(409);
      const dismissed = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(dismissed.id, s.primary.id, "FALSE_ALARM", 1);
      expect((await extend(dismissed.id, s.primary)).status).toBe(409);
      // 거절된 요청은 아무것도 남기지 않습니다.
      expect(await auditRows(incident.id, "CONTACT_VIEW_EXTENDED")).toHaveLength(0);
      const [row] = await db.select().from(incidents).where(eq(incidents.id, incident.id));
      expect(row?.contactViewExtendCount).toBeNull();
    });

    it("같은 연장 요청이 동시에 와도 한 번만 연장한다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(incident.id, s.primary.id, "ON_SITE", AFTER_CLOSE - 5);
      const results = await Promise.all([extend(incident.id, s.primary), extend(incident.id, s.primary), extend(incident.id, s.primary)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      const [row] = await db.select().from(incidents).where(eq(incidents.id, incident.id));
      expect(row?.contactViewExtendCount).toBe(1);
    });

    it("canExtendContactView는 끝나기 10분 전부터 조치한 본인에게만 참이다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(incident.id, s.primary.id, "ON_SITE", AFTER_CLOSE - 20);
      expect((await detail(incident.id, s.primary)).body.data.myPermissions.canExtendContactView).toBe(false);
      await rewind(incident.id, 15);
      expect((await detail(incident.id, s.primary)).body.data.myPermissions.canExtendContactView).toBe(true);
      expect((await detail(incident.id, s.secondary)).body.data.myPermissions.canExtendContactView).toBe(false);
    });
  });

  // ── 감사 로그와 비상 기록 ────────────────────────────────────────────────
  describe("감사 로그 저장을 막은 상태", () => {
    it("주소를 조회하면 응답에 주소가 있고 AUDIT_FALLBACK 로그가 1줄 남는다. 배정되지 않은 담당자는 같은 상태에서도 403이다", async () => {
      const lines: string[] = [];
      const onFallback = vi.fn();
      const failing: AuditLog = { record: async () => Promise.reject(new Error("audit store down")), recordMany: async () => Promise.reject(new Error("audit store down")) };
      const blocked = await buildApp({
        logger: logger(lines),
        checkDatabase: async () => undefined,
        incidents: { db, config, jwtSecret: SECRET, cipher, logger: logger(lines), auditLog: failing, onAuditFallback: onFallback },
      });
      try {
        const s = await setup();
        const incident = await makeIncident(s.recipient.id, s.camera.id);
        const res = await req("GET", `/incidents/${incident.id}`, asToken(s.primary), blocked);
        expect(res.status, res.raw).toBe(200);
        expect(res.body.data.recipient).toMatchObject({ addressDetail: ADDRESS_PLAIN, phone: PHONE_PLAIN });
        const fallbackLines = lines.filter((line) => line.includes('"AUDIT_FALLBACK"'));
        expect(fallbackLines).toHaveLength(1);
        expect(JSON.parse(fallbackLines[0]!)).toMatchObject({ action: "INCIDENT_ADDRESS_VIEWED", targetId: incident.id, actorId: s.primary.id });
        expect(fallbackLines[0]).not.toContain(ADDRESS_PLAIN);
        expect(onFallback).toHaveBeenCalledTimes(1);

        const denied = await req("GET", `/incidents/${incident.id}`, asToken(s.outsider), blocked);
        expect(denied.status).toBe(404);
        expect(denied.raw).not.toContain(ADDRESS_PLAIN);
        expect(lines.filter((line) => line.includes('"AUDIT_FALLBACK"'))).toHaveLength(1);

        // 주소가 닫힌 응답은 감사 로그를 저장하지 않으므로 비상 기록도 없습니다.
        const closed = await makeIncident(s.recipient.id, s.camera.id);
        await closeBy(closed.id, s.primary.id, "ON_SITE", AFTER_CLOSE + 1);
        expect((await req("GET", `/incidents/${closed.id}`, asToken(s.primary), blocked)).status).toBe(200);
        expect(lines.filter((line) => line.includes('"AUDIT_FALLBACK"'))).toHaveLength(1);
      } finally {
        await blocked.close();
      }
    });

    it("감사 로그 저장이 제한 시간 안에 끝나지 않아도 주소를 보여 주고 비상 기록을 남긴다", async () => {
      const lines: string[] = [];
      const hanging: AuditLog = { record: () => new Promise(() => undefined), recordMany: () => new Promise(() => undefined) };
      const slow = await buildApp({
        logger: logger(lines),
        checkDatabase: async () => undefined,
        incidents: { db, config, jwtSecret: SECRET, cipher, logger: logger(lines), auditLog: hanging },
      });
      try {
        const s = await setup();
        const incident = await makeIncident(s.recipient.id, s.camera.id);
        const startedAt = Date.now();
        const res = await req("GET", `/incidents/${incident.id}`, asToken(s.primary), slow);
        expect(res.status).toBe(200);
        expect(res.body.data.recipient.addressDetail).toBe(ADDRESS_PLAIN);
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(config.audit.fallback_save_timeout_sec * 1000 - 100);
        expect(lines.filter((line) => line.includes('"AUDIT_FALLBACK"'))).toHaveLength(1);
      } finally {
        await slow.close();
      }
    }, 15_000);
  });

  // ── 상세: 내 알림 ID (#314) ──────────────────────────────────────────────
  describe("상세의 myNotification", () => {
    it("1차 담당자는 자기 1차 알림 ID를, 2차 전이 뒤 2차 담당자는 자기 2차 알림 ID를 받는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id, { status: "NOTIFYING_1ST" });
      const first = await makeNotification(incident.id, s.primary.id, { step: 1, secondsAgo: 20 });

      const before = await detail(incident.id, s.primary);
      expect(before.status, before.raw).toBe(200);
      expect(IncidentDetail.safeParse(before.body.data).success).toBe(true);
      expect(before.body.data.myNotification).toEqual({ id: first.id, step: 1 });
      expect((await detail(incident.id, s.secondary)).body.data.myNotification).toBeNull();

      await db.update(incidents).set({ status: "NOTIFYING_2ND", currentStep: 2 }).where(eq(incidents.id, incident.id));
      const second = await makeNotification(incident.id, s.secondary.id, { step: 2 });
      const after = await detail(incident.id, s.secondary);
      expect(after.body.data.myNotification).toEqual({ id: second.id, step: 2 });
      // 1차 담당자는 자기 알림을 그대로 받고, 2차 알림 ID를 받지 않는다.
      expect((await detail(incident.id, s.primary)).body.data.myNotification).toEqual({ id: first.id, step: 1 });
    });

    it("같은 사람에게 알림이 여러 건이면 가장 최근 것이고, 다른 사건·보호자·일반 알림은 고르지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id, { status: "NOTIFYING_2ND", currentStep: 2 });
      const other = await makeIncident(s.recipient.id, s.camera.id);
      await makeNotification(incident.id, s.primary.id, { step: 1, secondsAgo: 60 });
      const latest = await makeNotification(incident.id, s.primary.id, { step: 2, secondsAgo: 10 });
      // 더 최근이어도 체인 단계가 없는 알림, 보호자 알림, 다른 사건의 알림, 다른 사람의 알림은 후보가 아니다.
      await makeNotification(incident.id, s.primary.id, { step: null, type: "INCIDENT_CLOSED", channel: "GENERAL", secondsAgo: 1 });
      await makeNotification(incident.id, s.primary.id, { step: null, type: "INCIDENT_GUARDIAN", secondsAgo: 2 });
      await makeNotification(other.id, s.primary.id, { step: 1, secondsAgo: 0 });
      await makeNotification(incident.id, s.secondary.id, { step: 2, secondsAgo: 0 });
      const res = await detail(incident.id, s.primary);
      expect(res.body.data.myNotification).toEqual({ id: latest.id, step: 2 });
    });

    it("같은 시각의 1·2차 알림이 있으면 2차를 고른다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id, { status: "NOTIFYING_2ND", currentStep: 2 });
      const first = await makeNotification(incident.id, s.primary.id, { step: 1 });
      const second = await makeNotification(incident.id, s.primary.id, { step: 2 });
      await db.update(notifications).set({ createdAt: sql`now()` as unknown as Date }).where(eq(notifications.incidentId, incident.id));
      const rows = await db.select({ id: notifications.id, at: notifications.createdAt }).from(notifications).where(eq(notifications.incidentId, incident.id));
      expect(new Set(rows.map((r) => r.at.getTime())).size).toBe(1); // 두 행의 시각이 정말 같아야 이 시험이 뜻이 있다
      expect(second.id).not.toBe(first.id);
      const res = await detail(incident.id, s.primary);
      expect(res.body.data.myNotification).toEqual({ id: second.id, step: 2 });
    });

    it("step이 있어도 체인 알림 종류가 아닌 알림은 고르지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id, { status: "NOTIFYING_1ST" });
      const chain = await makeNotification(incident.id, s.primary.id, { step: 1, secondsAgo: 30 });
      await makeNotification(incident.id, s.primary.id, { step: 2, type: "INCIDENT_CLOSED", channel: "GENERAL", secondsAgo: 1 });
      const res = await detail(incident.id, s.primary);
      expect(res.body.data.myNotification).toEqual({ id: chain.id, step: 1 });
    });

    it("알림을 받지 않은 배정 담당자는 null이다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id, { status: "NOTIFYING_1ST" });
      await makeNotification(incident.id, s.primary.id, { step: 1 });
      const res = await detail(incident.id, s.social);
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data.myNotification).toBeNull();
    });

    it("보호자·관리자와 배정되지 않은(다른 기관 포함) 담당자는 상세를 받지 못하고 알림 ID가 응답에 없다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id, { status: "NOTIFYING_1ST" });
      const notification = await makeNotification(incident.id, s.primary.id, { step: 1 });
      const [otherAgency] = await db
        .insert(agencies)
        .values({ sido: "서울특별시", sigungu: "중구", name: "다른 기관", reportEmail: "other@example.test", phone: "02-111-1111" })
        .returning();
      const foreign = await makeUser("CARE_WORKER");
      await db.update(users).set({ agencyId: otherAgency!.id }).where(eq(users.id, foreign.id));
      const callers = [await makeUser("GUARDIAN"), await makeUser("ADMIN"), s.outsider, foreign];
      for (const user of callers) {
        const res = await detail(incident.id, user);
        expect(res.status, `${user.role} ${res.raw}`).toBe(user.role === "ADMIN" ? 403 : 404);
        expect(res.raw).not.toContain("myNotification");
        expect(res.raw).not.toContain(notification.id);
      }
    });

    it("사건 상세를 불러도 알림 상태나 열람 기록이 바뀌지 않는다(READ는 앱의 보고로만 기록)", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id, { status: "NOTIFYING_1ST" });
      const notification = await makeNotification(incident.id, s.primary.id, { step: 1 });
      await detail(incident.id, s.primary);
      await detail(incident.id, s.primary);
      const [after] = await db.select().from(notifications).where(eq(notifications.id, notification.id));
      expect(after).toMatchObject({ status: "SENT" });
      expect(await db.select().from(notificationEvents).where(eq(notificationEvents.notificationId, notification.id))).toHaveLength(0);
      const [row] = await db.select().from(incidents).where(eq(incidents.id, incident.id));
      expect(row).toMatchObject({ status: "NOTIFYING_1ST", timerPhase: "READ" });
    });
  });

  // ── 응답 필드의 허용 목록 ────────────────────────────────────────────────
  describe("응답에 넣지 않는 것", () => {
    const FORBIDDEN = [HEALTH_PLAIN, "healthNotes", "health_notes", LIVING_PLAIN, "emergencyContacts", "가상보호자", "010-7777-6666", "birthDate", "1945-03-02", "phoneEnc", "addressDetailEnc"];
    const DETAIL_KEYS = [
      "assignees", "action", "cameras", "chain", "close", "detectedAt", "detection", "displayNo", "emergencyCall", "escalationMode", "falseAlarmReason", "guardian", "id",
      "isTest", "lateBySec", "live", "lying", "myNotification", "myPermissions", "outcome", "recipient", "recovery", "reopenedFromId", "report", "resumedAt", "status", "type",
    ].sort();
    const LIST_KEYS = ["action", "cameras", "chain", "closeMethod", "detectedAt", "displayNo", "emergencyCall", "id", "isTest", "myPermissions", "outcome", "recipient", "status", "type"].sort();

    it("상세는 정해진 키만 주고 건강정보·비상연락망·생활환경·생년월일·암호문이 없다", async () => {
      const s = await setup();
      const open = await makeIncident(s.recipient.id, s.camera.id);
      const closed = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(closed.id, s.primary.id, "ON_SITE", AFTER_CLOSE + 1);
      for (const id of [open.id, closed.id]) {
        for (const user of [s.primary, s.social]) {
          const res = await detail(id, user);
          expect(Object.keys(res.body.data).sort()).toEqual(DETAIL_KEYS);
          expect(Object.keys(res.body.data.recipient).sort()).toEqual(
            id === open.id ? ["addressDetail", "addressError", "addressRegion", "age", "gender", "id", "name", "phone"] : ["addressRegion", "age", "gender", "id", "name"],
          );
          for (const word of FORBIDDEN) expect(res.raw, word).not.toContain(word);
        }
      }
    });

    it("목록 한 줄의 closeMethod는 끝나지 않은 사건은 null, 새 사건으로 이어져 끝난 사건은 NEW_INCIDENT다(#401)", async () => {
      const s = await setup();
      const open = await makeIncident(s.recipient.id, s.camera.id);
      const chained = await makeIncident(s.recipient.id, s.camera.id, { status: "RESOLVED", closeMethod: "NEW_INCIDENT", closedAt: new Date(Date.now() - 60_000) });
      const res = await req("GET", `/incidents?recipientId=${s.recipient.id}&limit=100`, asToken(s.primary));
      expect(res.status, res.raw).toBe(200);
      const byId = new Map<string, { closeMethod: string | null }>(res.body.data.map((i: { id: string; closeMethod: string | null }) => [i.id, i]));
      expect(byId.get(open.id)?.closeMethod).toBeNull();
      expect(byId.get(chained.id)?.closeMethod).toBe("NEW_INCIDENT");
    });

    it("목록 한 줄은 정해진 키만 주고 상세 주소·전화번호·건강정보가 없다(진행 중·대응 중·지난 사건 모두)", async () => {
      const s = await setup();
      const open = await makeIncident(s.recipient.id, s.camera.id);
      const responding = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(responding.id, s.primary.id, "ON_SITE", 5);
      const past = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(past.id, s.primary.id, "ON_SITE", AFTER_CLOSE + 5);
      const res = await req("GET", `/incidents?recipientId=${s.recipient.id}&limit=100`, asToken(s.primary));
      expect(res.status, res.raw).toBe(200);
      expect(res.body.data).toHaveLength(3);
      for (const item of res.body.data) {
        expect(Object.keys(item).sort()).toEqual(LIST_KEYS);
        expect(Object.keys(item.recipient).sort()).toEqual(["id", "name"]);
        expect(IncidentListItem.safeParse(item).success).toBe(true);
      }
      for (const word of [...FORBIDDEN, ADDRESS_PLAIN, PHONE_PLAIN, "addressDetail", "phone"]) expect(res.raw, word).not.toContain(word);
      expect(res.body.data.map((i: { id: string }) => i.id)).toEqual([open.id, responding.id, past.id]);
    });

    it("로그와 감사 로그 detail에 이름·주소·전화번호가 없다", async () => {
      expect(logLines.length).toBeGreaterThan(0);
      for (const line of logLines) {
        expect(line).not.toContain(ADDRESS_PLAIN);
        expect(line).not.toContain(PHONE_PLAIN);
        expect(line).not.toContain("가상대상자");
      }
      const rows = await db.select({ detail: auditLogs.detail }).from(auditLogs);
      for (const row of rows) {
        expect(JSON.stringify(row.detail)).not.toContain(ADDRESS_PLAIN);
        expect(JSON.stringify(row.detail)).not.toContain(PHONE_PLAIN);
      }
    });
  });

  // ── 직전 10초 좌표 ───────────────────────────────────────────────────────
  describe("GET /incidents/{incidentId}/clips", () => {
    const frame = (t: number) => ({ t, posture: "STANDING", lm: Array.from({ length: 33 }, () => [0.5, 0.5, 0.9]) });
    async function addClip(incidentId: string, deviceId: string) {
      await db.insert(incidentClips).values({ incidentId, deviceId, fps: 15, startAt: new Date("2026-12-08T05:00:00Z"), frames: [frame(0), frame(66)] });
    }

    it("카메라별 좌표를 주고 사건을 감지한 카메라에 isDetected가 참이다", async () => {
      const s = await setup();
      const [other] = await db
        .insert(devices)
        .values({ recipientId: s.recipient.id, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" })
        .returning();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await addClip(incident.id, s.camera.id);
      await addClip(incident.id, other!.id);
      const res = await req("GET", `/incidents/${incident.id}/clips`, asToken(s.social));
      expect(res.status, res.raw).toBe(200);
      expect(IncidentClipsResponse.safeParse(res.body.data).success).toBe(true);
      expect(res.body.data).toMatchObject({ isExpired: false, expiresAt: null });
      expect(res.body.data.clips).toHaveLength(2);
      expect(res.body.data.clips.find((c: { deviceId: string }) => c.deviceId === s.camera.id)).toMatchObject({ label: "거실", isDetected: true, fps: 15, schemaVersion: 1, landmarkModel: "mediapipe-pose-33" });
      expect(res.body.data.clips.find((c: { deviceId: string }) => c.deviceId === other!.id)).toMatchObject({ isDetected: false });
      expect(res.body.data.clips[0].frames).toHaveLength(2);
    });

    it("보고서가 승인된 뒤 보존 기간이 지나면 좌표 행이 남아 있어도 내주지 않고 isExpired가 참이다", async () => {
      const days = config.retention.clip_after_report_day;
      const s = await setup();
      const expired = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(expired.id, s.primary.id, "ON_SITE", 60);
      await addClip(expired.id, s.camera.id);
      await db.insert(reports).values({ type: "INCIDENT", recipientId: s.recipient.id, incidentId: expired.id, status: "APPROVED", isTest: false, approvedAt: sql`now() - make_interval(days => ${days + 1})` as unknown as Date });
      const kept = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(kept.id, s.primary.id, "ON_SITE", 60);
      await addClip(kept.id, s.camera.id);
      // 사건은 보존 기간보다 오래전에 끝났어도 보고서 승인이 최근이면 승인 뒤부터 셉니다.
      await db.execute(sql`UPDATE incidents SET closed_at = now() - make_interval(days => ${days + 5}) WHERE id = ${kept.id}`);
      await db.insert(reports).values({ type: "INCIDENT", recipientId: s.recipient.id, incidentId: kept.id, status: "APPROVED", isTest: false, approvedAt: sql`now() - make_interval(days => ${days - 1})` as unknown as Date });

      const gone = await req("GET", `/incidents/${expired.id}/clips`, asToken(s.primary));
      expect(gone.status).toBe(200);
      expect(gone.body.data).toMatchObject({ isExpired: true, clips: [] });
      expect(gone.body.data.expiresAt).toEqual(expect.any(String));
      const still = await req("GET", `/incidents/${kept.id}/clips`, asToken(s.primary));
      expect(still.body.data).toMatchObject({ isExpired: false });
      expect(still.body.data.clips).toHaveLength(1);
    });

    it("보고서가 없거나 승인 전이면 종료 뒤 보존 기간이 지났을 때 만료이고, 진행 중이면 만료가 아니다 (#639)", async () => {
      const days = config.retention.clip_after_report_day;
      const s = await setup();
      const noReport = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(noReport.id, s.primary.id, "ON_SITE", 60);
      await db.execute(sql`UPDATE incidents SET closed_at = now() - make_interval(days => ${days}, hours => 1) WHERE id = ${noReport.id}`);
      await addClip(noReport.id, s.camera.id);
      expect((await req("GET", `/incidents/${noReport.id}/clips`, asToken(s.primary))).body.data).toMatchObject({ isExpired: true, clips: [] });

      // 승인 전 보고서가 있어도 종료 뒤 같은 날 수에 만료입니다(경계 앞뒤 한 시간).
      const pending = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(pending.id, s.primary.id, "ON_SITE", 60);
      await db.execute(sql`UPDATE incidents SET closed_at = now() - make_interval(days => ${days}, hours => 1) WHERE id = ${pending.id}`);
      await db.insert(reports).values({ type: "INCIDENT", recipientId: s.recipient.id, incidentId: pending.id, status: "PENDING_REVIEW", isTest: false });
      await addClip(pending.id, s.camera.id);
      expect((await req("GET", `/incidents/${pending.id}/clips`, asToken(s.primary))).body.data).toMatchObject({ isExpired: true, clips: [] });

      const pendingRecent = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(pendingRecent.id, s.primary.id, "ON_SITE", 60);
      await db.execute(sql`UPDATE incidents SET closed_at = now() - make_interval(days => ${days}, hours => -1) WHERE id = ${pendingRecent.id}`);
      await db.insert(reports).values({ type: "INCIDENT", recipientId: s.recipient.id, incidentId: pendingRecent.id, status: "PENDING_REVIEW", isTest: false });
      await addClip(pendingRecent.id, s.camera.id);
      const recentBody = (await req("GET", `/incidents/${pendingRecent.id}/clips`, asToken(s.primary))).body.data;
      expect(recentBody).toMatchObject({ isExpired: false });
      expect(recentBody.expiresAt).toEqual(expect.any(String));
      expect(recentBody.clips).toHaveLength(1);

      const open = await makeIncident(s.recipient.id, s.camera.id);
      expect((await req("GET", `/incidents/${open.id}/clips`, asToken(s.primary))).body.data).toMatchObject({ isExpired: false, expiresAt: null, clips: [] });
    });

    it("승인이 늦어도 종료 뒤 최장 기간이 지나면 만료이고, 기한은 정기 작업의 clipExpiresAt과 같다 (#639)", async () => {
      const cap = config.retention.clip_max_after_close_day;
      const s = await setup();
      const late = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(late.id, s.primary.id, "ON_SITE", 60);
      await db.execute(sql`UPDATE incidents SET closed_at = now() - make_interval(days => ${cap}, hours => 1) WHERE id = ${late.id}`);
      await db.insert(reports).values({ type: "INCIDENT", recipientId: s.recipient.id, incidentId: late.id, status: "APPROVED", isTest: false, approvedAt: sql`now() - make_interval(days => 1)` as unknown as Date });
      await addClip(late.id, s.camera.id);
      expect((await req("GET", `/incidents/${late.id}/clips`, asToken(s.primary))).body.data).toMatchObject({ isExpired: true, clips: [] });

      const underCap = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(underCap.id, s.primary.id, "ON_SITE", 60);
      await db.execute(sql`UPDATE incidents SET closed_at = now() - make_interval(days => ${cap}, hours => -1) WHERE id = ${underCap.id}`);
      await db.insert(reports).values({ type: "INCIDENT", recipientId: s.recipient.id, incidentId: underCap.id, status: "APPROVED", isTest: false, approvedAt: sql`now() - make_interval(days => 1)` as unknown as Date });
      await addClip(underCap.id, s.camera.id);
      const body = (await req("GET", `/incidents/${underCap.id}/clips`, asToken(s.primary))).body.data;
      expect(body).toMatchObject({ isExpired: false });
      expect(body.clips).toHaveLength(1);

      // 응답의 expiresAt은 정기 작업이 쓰는 규칙(clipExpiresAt)으로 센 값과 같다.
      const [row] = await db
        .select({ closedAt: incidents.closedAt, approvedAt: reports.approvedAt })
        .from(incidents)
        .innerJoin(reports, eq(reports.incidentId, incidents.id))
        .where(eq(incidents.id, underCap.id));
      expect(body.expiresAt).toBe(clipExpiresAt({ closedAt: row!.closedAt, reportApprovedAt: row!.approvedAt }, config.retention)!.toISOString());
    });
  });

  // ── 목록 ─────────────────────────────────────────────────────────────────
  describe("GET /incidents", () => {
    async function listAll(token: string, query = "", pageSize = 3) {
      const ids: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 50; guard += 1) {
        const res: Awaited<ReturnType<typeof req>> = await req("GET", `/incidents?limit=${pageSize}${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, token);
        expect(res.status, res.raw).toBe(200);
        ids.push(...res.body.data.map((i: { id: string }) => i.id));
        cursor = res.body.meta?.nextCursor ?? null;
        if (cursor === null) return ids;
      }
      throw new Error("끝나지 않는 커서");
    }

    it("배정된 대상자의 사건만, 진행 중 → 대응 중 → 지난 사건 순으로, 커서로 이어 받으면 겹치거나 빠지는 줄이 없다", async () => {
      const s = await setup();
      const other = await setup(); // 이 담당자에게 배정되지 않은 대상자
      const active: string[] = [];
      for (let i = 0; i < 3; i += 1) active.push((await makeIncident(s.recipient.id, s.camera.id, { detectedAt: minutesAgo(10 - i) as unknown as Date, timerDueAt: minutesAgo(-1 - i) as unknown as Date })).id);
      const recovery = await makeIncident(s.recipient.id, s.camera.id, { status: "RECOVERY_PENDING", timerPhase: "RECOVERY_RENOTICE", detectedAt: minutesAgo(20) as unknown as Date });
      const unobserved = await makeIncident(s.recipient.id, s.camera.id, { timerPhase: "UNOBSERVED", detectedAt: minutesAgo(12) as unknown as Date, timerDueAt: minutesAgo(-30) as unknown as Date });
      const responding: string[] = [];
      for (let i = 0; i < 2; i += 1) {
        const incident = await makeIncident(s.recipient.id, s.camera.id, { detectedAt: minutesAgo(300 - i) as unknown as Date });
        await closeBy(incident.id, s.primary.id, "ON_SITE", 10 + i * 5);
        responding.push(incident.id);
      }
      const past: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const incident = await makeIncident(s.recipient.id, s.camera.id, { detectedAt: minutesAgo(1000 + i * 100) as unknown as Date });
        await closeBy(incident.id, s.primary.id, i % 2 === 0 ? "ON_SITE" : "FALSE_ALARM", 990 + i * 100);
        past.push(incident.id);
      }
      await makeIncident(other.recipient.id, other.camera.id);

      const expected = [active[0]!, active[1]!, active[2]!, unobserved.id, recovery.id, responding[0]!, responding[1]!, ...past];
      // 위험 지속은 마감이 이른 순이고 `active`는 마감이 늦어지는 순입니다(i가 커질수록 마감이 늦음 → 위 코드의 -1 - i 는 더 먼 미래).
      const all = await listAll(asToken(s.primary), `&recipientId=${s.recipient.id}`);
      expect(all).toEqual(expected);
      expect(new Set(all).size).toBe(all.length);
      // 페이지 크기가 달라도 같은 순서입니다.
      expect(await listAll(asToken(s.primary), `&recipientId=${s.recipient.id}`, 1)).toEqual(expected);
      expect(await listAll(asToken(s.primary), `&recipientId=${s.recipient.id}`, 100)).toEqual(expected);
      // 배정되지 않은 대상자의 사건은 어떤 조건에서도 나오지 않습니다.
      const everything = await listAll(asToken(s.primary), "", 100);
      expect(everything.every((id) => id !== undefined)).toBe(true);
      const probe = await req("GET", `/incidents?recipientId=${other.recipient.id}`, asToken(s.primary));
      expect(probe.body.data).toEqual([]);
    });

    it("줄마다 myPermissions(view, contactViewUntil)를 상세와 같은 판단으로 준다", async () => {
      const s = await setup();
      const responding = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(responding.id, s.primary.id, "ON_SITE", 10);
      const acted = await actedAtOf(responding.id);
      const dismissed = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(dismissed.id, s.primary.id, "FALSE_ALARM", 2);
      const open = await makeIncident(s.recipient.id, s.camera.id);
      const byId = async (user: User) => {
        const res = await req("GET", `/incidents?recipientId=${s.recipient.id}&limit=100`, asToken(user));
        return new Map<string, { myPermissions: { view: string; contactViewUntil: string | null }; action: { actionType: string } | null }>(res.body.data.map((i: { id: string }) => [i.id, i]));
      };
      const mine = await byId(s.primary);
      expect(mine.get(open.id)?.myPermissions).toEqual({ view: "RESPONSE", contactViewUntil: null });
      expect(mine.get(responding.id)?.myPermissions).toEqual({ view: "RESPONSE", contactViewUntil: new Date(acted.getTime() + AFTER_CLOSE * 60_000).toISOString() });
      expect(mine.get(dismissed.id)?.myPermissions).toEqual({ view: "RECORD", contactViewUntil: null });
      expect(mine.get(responding.id)?.action?.actionType).toBe("ON_SITE");
      const social = await byId(s.social);
      expect(social.get(responding.id)?.myPermissions).toEqual({ view: "RECORD", contactViewUntil: null });
      expect(social.get(open.id)?.myPermissions).toEqual({ view: "RESPONSE", contactViewUntil: null });
      // 상세와 같은 판단입니다.
      for (const [id, item] of mine) expect((await detail(id, s.primary)).body.data.myPermissions).toMatchObject(item.myPermissions);
    });

    it("열람을 연장한 본인에게만 연장한 시간까지 대응 중이다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, s.camera.id);
      await closeBy(incident.id, s.primary.id, "ON_SITE", AFTER_CLOSE - 5);
      expect((await extend(incident.id, s.primary)).status).toBe(200);
      await rewind(incident.id, 15);
      const view = async (user: User) => (await req("GET", `/incidents?recipientId=${s.recipient.id}`, asToken(user))).body.data[0].myPermissions;
      expect((await view(s.primary)).view).toBe("RESPONSE");
      expect((await view(s.secondary)).view).toBe("RECORD");
    });

    it("상태(여러 개)·종류·기간·대상자·테스트 표시로 거른다", async () => {
      const s = await setup();
      const second = await setup();
      await db.insert(recipientAssignments).values({ recipientId: second.recipient.id, userId: s.primary.id, alertPriority: null });
      const fall = await makeIncident(s.recipient.id, s.camera.id, { detectedAt: minutesAgo(60 * 24 * 3) as unknown as Date });
      const help = await makeIncident(s.recipient.id, s.camera.id, { type: "HELP_REQUEST", detectedAt: minutesAgo(30) as unknown as Date });
      const resolved = await makeIncident(s.recipient.id, s.camera.id, { detectedAt: minutesAgo(60 * 2) as unknown as Date });
      await closeBy(resolved.id, s.primary.id, "ON_SITE", AFTER_CLOSE + 10);
      const test = await makeIncident(s.recipient.id, s.camera.id, { isTest: true, detectedAt: minutesAgo(15) as unknown as Date });
      const elsewhere = await makeIncident(second.recipient.id, second.camera.id, { detectedAt: minutesAgo(45) as unknown as Date });
      const token = asToken(s.primary);
      const ids = async (query: string) => (await listAll(token, query, 100)).sort();
      const sorted = (...list: string[]) => list.sort();

      expect(await ids(`&recipientId=${s.recipient.id}&status=RESOLVED`)).toEqual([resolved.id]);
      expect(await ids(`&recipientId=${s.recipient.id}&status=RESOLVED&status=RECOVERY_PENDING`)).toEqual([resolved.id]);
      expect(await ids(`&recipientId=${s.recipient.id}&status=ESCALATED_119&status=RESOLVED`)).toEqual(sorted(fall.id, help.id, resolved.id, test.id));
      expect(await ids(`&recipientId=${s.recipient.id}&type=HELP_REQUEST`)).toEqual([help.id]);
      expect(await ids(`&recipientId=${s.recipient.id}&isTest=false`)).toEqual(sorted(fall.id, help.id, resolved.id));
      expect(await ids(`&recipientId=${s.recipient.id}`)).toEqual(sorted(fall.id, help.id, resolved.id, test.id));
      const from = encodeURIComponent(new Date(Date.now() - 60 * 60_000).toISOString());
      expect(await ids(`&recipientId=${s.recipient.id}&from=${from}`)).toEqual(sorted(help.id, test.id));
      const to = encodeURIComponent(new Date(Date.now() - 60 * 60_000).toISOString());
      expect(await ids(`&recipientId=${s.recipient.id}&to=${to}`)).toEqual(sorted(fall.id, resolved.id));
      expect(await ids(`&recipientId=${second.recipient.id}`)).toEqual([elsewhere.id]);
    });

    it("limit·커서·기간·상태 값이 틀리면 400 VALIDATION_FAILED이고 기본은 20건이다", async () => {
      const s = await setup();
      const token = asToken(s.primary);
      for (const query of ["limit=0", "limit=101", "limit=abc", "cursor=%EA%B9%A8%EC%A7%84", "status=DETECTED", "type=SPAM", "recipientId=r-1", `from=${encodeURIComponent("어제")}`, "isTest=yes", `from=${encodeURIComponent("2026-12-08T00:00:00+09:00")}&to=${encodeURIComponent("2026-12-07T00:00:00+09:00")}`]) {
        const res = await req("GET", `/incidents?${query}`, token);
        expect(res.status, query).toBe(400);
        expect(res.body.error?.code).toBe("VALIDATION_FAILED");
      }
      for (let i = 0; i < 21; i += 1) await makeIncident(s.recipient.id, s.camera.id, { detectedAt: minutesAgo(100 + i) as unknown as Date });
      const first = await req("GET", `/incidents?recipientId=${s.recipient.id}`, token);
      expect(first.body.data).toHaveLength(20);
      expect(first.body.meta?.nextCursor).toEqual(expect.any(String));
      const last = await req("GET", `/incidents?recipientId=${s.recipient.id}&cursor=${encodeURIComponent(first.body.meta!.nextCursor!)}`, token);
      expect(last.body.data).toHaveLength(1);
      expect(last.body.meta?.nextCursor).toBeNull();
    });
  });

  describe("POST /incidents/{incidentId}/state-confirmations (#129)", () => {
    const confirm = (incidentId: string, user: User) => req("POST", `/incidents/${incidentId}/state-confirmations`, asToken(user));
    const unobserved = (recipientId: string) =>
      makeIncident(recipientId, null, { status: "NOTIFYING_2ND", currentStep: 2, timerPhase: "UNOBSERVED", timerDueAt: sql`now() + interval '60 seconds'` as unknown as Date });

    it("1·2차 담당자가 누르면 회복 확인 대기로 바꿔 체인을 멈추고, 다시 누르면 바꾸지 않는다", async () => {
      const s = await setup();
      const incident = await unobserved(s.recipient.id);
      updated.mockClear();

      const first = await confirm(incident.id, s.secondary);
      const again = await confirm(incident.id, s.primary);

      expect(first.status).toBe(200);
      expect(first.body.data).toEqual({ incidentId: incident.id, isConfirmed: true, status: "RECOVERY_PENDING" });
      expect(again.body.data).toEqual({ incidentId: incident.id, isConfirmed: false, status: "RECOVERY_PENDING" });
      const [row] = await db.select().from(incidents).where(eq(incidents.id, incident.id));
      expect(row).toMatchObject({ status: "RECOVERY_PENDING", timerPhase: "RECOVERY_RENOTICE" });
      expect(row!.chainStoppedAt).toBeInstanceOf(Date);
      const events = await db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incident.id), eq(incidentEvents.kind, "UNOBSERVED")));
      expect(events.map((e) => e.detail)).toEqual([expect.objectContaining({ reason: "STATE_CONFIRMED" })]);
      expect(updated).toHaveBeenCalledTimes(1);
      // 감사 로그는 바꾼 요청 한 번만
      const audits = await auditRows(incident.id, "INCIDENT_STATE_CONFIRMED");
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actorId: s.secondary.id, targetType: "INCIDENT", result: "SUCCESS", traceId: first.body.meta?.traceId });
      expect(audits[0]!.detail).toEqual({ fromStatus: "NOTIFYING_2ND", toStatus: "RECOVERY_PENDING" });
    });

    it("상세의 recovery는 확인 이력의 시각이고, 재통보 이력이 뒤에 남아도 STAFF_CONFIRMED이다 (#1130)", async () => {
      const s = await setup();
      const incident = await unobserved(s.recipient.id);
      await confirm(incident.id, s.primary);
      await db.insert(incidentEvents).values({ incidentId: incident.id, kind: "RECOVERED", detail: { renotice: true }, occurredAt: new Date() });

      const res = await req("GET", `/incidents/${incident.id}`, asToken(s.primary));

      const [event] = await db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, incident.id), eq(incidentEvents.kind, "UNOBSERVED")));
      expect(res.body.data.recovery).toEqual({ by: "STAFF_CONFIRMED", at: event!.occurredAt.toISOString() });
    });

    it("확인 이력이 없는 회복 확인 대기(재확인 회복)는 MOVEMENT이고, 그 밖의 상태는 null이다 (#1130)", async () => {
      const s = await setup();
      const stoppedAt = new Date("2026-12-08T05:10:00.000Z");
      const recovered = await makeIncident(s.recipient.id, null, { status: "RECOVERY_PENDING", timerPhase: "RECOVERY_RENOTICE", chainStoppedAt: stoppedAt });
      await db.insert(incidentEvents).values({ incidentId: recovered.id, kind: "RECHECK", detail: { result: "RECOVERED" }, occurredAt: stoppedAt });
      const open = await unobserved(s.recipient.id);

      const res = await req("GET", `/incidents/${recovered.id}`, asToken(s.primary));
      const other = await req("GET", `/incidents/${open.id}`, asToken(s.primary));

      expect(res.body.data.recovery).toEqual({ by: "MOVEMENT", at: stoppedAt.toISOString() });
      expect(other.body.data.recovery).toBeNull();
    });

    it("상태를 볼 수 없음이 아닌 진행 중 사건은 바꾸지 않는다", async () => {
      const s = await setup();
      const incident = await makeIncident(s.recipient.id, null, { status: "ESCALATED_119", timerPhase: "CALL_RETRY" });

      const res = await confirm(incident.id, s.primary);

      expect(res.body.data).toEqual({ incidentId: incident.id, isConfirmed: false, status: "ESCALATED_119" });
      expect(await auditRows(incident.id, "INCIDENT_STATE_CONFIRMED")).toHaveLength(0);
    });

    it("알림 순서가 없는 담당자·배정되지 않은 담당자·보호자는 부를 수 없고, 끝난 사건은 409다", async () => {
      const s = await setup();
      const incident = await unobserved(s.recipient.id);
      const guardian = await makeUser("GUARDIAN");

      expect((await confirm(incident.id, s.social)).body.error?.code).toBe("INCIDENT_ACTION_NOT_ALLOWED");
      expect((await confirm(incident.id, s.outsider)).status).toBe(404);
      expect((await confirm(incident.id, guardian)).body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      expect((await db.select().from(incidents).where(eq(incidents.id, incident.id)))[0]!.status).toBe("NOTIFYING_2ND");

      const closed = await makeIncident(s.recipient.id, null, { status: "RESOLVED", closedAt: new Date(), timerPhase: null });
      const res = await confirm(closed.id, s.primary);
      expect(res.status).toBe(409);
      expect(res.body.error?.code).toBe("INCIDENT_ALREADY_CLOSED");
    });
  });
});

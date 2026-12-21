import { randomBytes, randomUUID } from "node:crypto";
import { IncidentDetail, IncidentReopeningResponse } from "@ai-care/contracts";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig, type Logger } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox, type Outbox } from "@ai-care/shared/queue";
import { buildApp } from "../app.js";

// 이슈 #179(F-INC-09 오탐으로 끝낸 사건 다시 열기) 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 오탐은 조치 API로 저장하고, "10분이 지남"은 조치 시각을 DB 시각에서 앞으로 당겨 만듭니다. 시간의 기준은 설정 파일에서 읽습니다.
// 사람·주소·전화번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const REOPEN = config.incident.reopen_window_min;

const { agencies, devices, incidentClips, incidentDevices, incidentEvents, incidents, notifications, outboxMessages, recipientAssignments, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];
type IncidentInsert = typeof incidents.$inferInsert;

interface Body {
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- 시험에서 응답의 여러 모양을 읽습니다.
  error?: { code: string; message: string; details: any; traceId: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

describe.skipIf(!TEST_DB_URL)("오탐으로 끝낸 사건 다시 열기 (#179)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: Outbox;
  let app: FastifyInstance;
  let agencyId: string;
  const lines: string[] = [];
  const updated = vi.fn(async (_input: unknown) => undefined);
  const created = vi.fn(async (_input: unknown) => undefined);
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });
  const logger = (): Logger => createLogger({ service: "test", level: "debug", write: (line) => void lines.push(line) });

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
    outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger: createLogger({ service: "test", write: () => undefined }) });
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
    app = await buildApp({
      logger: logger(),
      checkDatabase: async () => undefined,
      incidents: { db, config, jwtSecret: SECRET, cipher, logger: logger() },
      actions: { db, outbox, config, jwtSecret: SECRET, logger: logger(), emergencyCall: null, incidentUpdated: updated },
      reopenings: { db, outbox, config, jwtSecret: SECRET, logger: logger(), realtime: { incidentUpdated: updated, incidentCreated: created } },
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

  // ── 도우미 ─────────────────────────────────────────────────────────────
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
  const asToken = (user: User) => issueAccessToken({ userId: user.id, role: user.role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function request(method: "GET" | "POST", url: string, user: User, payload?: unknown) {
    const res = await app.inject({
      method,
      url: `/api/v1${url}`,
      headers: { authorization: `Bearer ${asToken(user)}` },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
    return { status: res.statusCode, body: (res.body ? JSON.parse(res.body) : {}) as Body, raw: res.body };
  }

  /** 1차·2차·알림 순서 없는 사회복지사가 배정된 대상자, 배정되지 않은 담당자, 관리자, 거실 카메라 */
  async function setup() {
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(3).toString("hex").toUpperCase()}`,
        name: "가상대상자박순희",
        birthDate: "1944-05-06",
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
        healthNotesEnc: await cipher.encrypt("health", "가상 기저질환 메모"),
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: false,
        status: "ACTIVE",
      })
      .returning();
    const primary = await makeUser("CARE_WORKER");
    const secondary = await makeUser("CARE_WORKER");
    const social = await makeUser("SOCIAL_WORKER");
    const outsider = await makeUser("CARE_WORKER");
    const admin = await makeUser("ADMIN");
    await db.insert(recipientAssignments).values([
      { recipientId: recipient!.id, userId: primary.id, alertPriority: 1 },
      { recipientId: recipient!.id, userId: secondary.id, alertPriority: 2 },
      { recipientId: recipient!.id, userId: social.id, alertPriority: null },
    ]);
    const [camera] = await db
      .insert(devices)
      .values({ recipientId: recipient!.id, location: "LIVING_ROOM", label: "거실", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0" })
      .returning();
    return { recipient: recipient!, camera: camera!, primary, secondary, social, outsider, admin };
  }
  type World = Awaited<ReturnType<typeof setup>>;

  /** 체인이 진행 중인 낙상 사건(1차 단계)과 그 감지 카메라 줄·직전 10초 좌표 */
  async function makeIncident(s: World, overrides: Partial<IncidentInsert> = {}) {
    const sourceEventId = randomUUID();
    const [row] = await db
      .insert(incidents)
      .values({
        displayNo: `FALL-20261217-${randomBytes(4).toString("hex")}`,
        recipientId: s.recipient.id,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        isTest: true,
        traceId: randomUUID(),
        sourceDeviceId: s.camera.id,
        sourceEventId,
        detectedAt: sql`now() - interval '2 minutes'` as unknown as Date,
        receivedAt: sql`now() - interval '2 minutes'` as unknown as Date,
        currentStep: 1,
        stepEnteredAt: sql`now() - interval '1 minute'` as unknown as Date,
        timerPhase: "READ",
        timerDueAt: sql`now() + interval '1 minute'` as unknown as Date,
        score: 82,
        verification: "OK",
        features: { hipDropSpeed: 1.8, isNoMovement: true },
        configVersion: "cfg-1",
        ...overrides,
      })
      .returning();
    await db.insert(incidentDevices).values({ incidentId: row!.id, deviceId: s.camera.id, eventId: sourceEventId, eventType: "FALL_DETECTED", detectedAt: row!.detectedAt, shadowModel: { version: "s-1", score: 0.7 } });
    await db.insert(incidentClips).values({ incidentId: row!.id, deviceId: s.camera.id, fps: 15, startAt: new Date("2026-12-17T01:00:00Z"), frames: [{ t: 0 }, { t: 66 }] });
    return row!;
  }

  /** 조치 API로 오탐을 저장합니다(결과 분류 오탐 자동, 상태 `DISMISSED`). */
  async function dismiss(incidentId: string, user: User) {
    const res = await request("POST", `/incidents/${incidentId}/actions`, user, { clientRequestId: randomUUID(), actionType: "FALSE_ALARM", closeMethod: "SCREEN_ONLY" });
    expect(res.status, res.raw).toBe(200);
  }

  /** 오탐 조치가 `minutes`분 전에 있었던 것처럼 조치·종료·결과 분류 시각을 앞으로 당깁니다. */
  async function rewind(incidentId: string, minutes: number) {
    await db.execute(sql`UPDATE incident_actions SET acted_at = acted_at - make_interval(secs => ${minutes * 60}) WHERE incident_id = ${incidentId}`);
    await db.execute(
      sql`UPDATE incidents SET closed_at = closed_at - make_interval(secs => ${minutes * 60}), outcome_at = outcome_at - make_interval(secs => ${minutes * 60}) WHERE id = ${incidentId}`,
    );
  }

  const reopen = (incidentId: string, user: User) => request("POST", `/incidents/${incidentId}/reopenings`, user);
  const detail = async (incidentId: string, user: User) => {
    const res = await request("GET", `/incidents/${incidentId}`, user);
    expect(res.status, res.raw).toBe(200);
    return IncidentDetail.parse(res.body.data);
  };
  const incidentOf = async (id: string) => (await db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const childrenOf = (id: string) => db.select().from(incidents).where(eq(incidents.reopenedFromId, id));
  const eventsOf = (id: string, kind: string) => db.select().from(incidentEvents).where(and(eq(incidentEvents.incidentId, id), eq(incidentEvents.kind, kind as never)));
  const expectRefused = (res: { status: number; body: Body; raw: string }) => {
    expect(res.status, res.raw).toBe(409);
    expect(res.body.error?.code).toBe("INCIDENT_REOPEN_NOT_ALLOWED");
  };

  // ── 완료 조건 1: 10분 안이면 새 사건과 1차 알림 ─────────────────────────────
  describe("10분 안의 오탐 취소 (완료 조건 1·3)", () => {
    it("새 사건이 같은 감지 정보로 1차부터 시작하고, 1차 알림·확인 타이머가 다시 가며, 원래 사건은 DISMISSED 그대로 결과 분류만 기타가 된다", async () => {
      const s = await setup();
      const original = await makeIncident(s);
      await dismiss(original.id, s.primary);
      updated.mockClear();
      created.mockClear();

      const res = await reopen(original.id, s.primary);
      expect(res.status, res.raw).toBe(201);
      const data = IncidentReopeningResponse.parse(res.body.data);
      // looseObject라 스키마 검사만으로는 키가 더 붙어도 통과한다. 응답에는 ID 두 개만 둔다.
      expect(Object.keys(res.body.data as object).sort()).toEqual(["incidentId", "reopenedFromId"]);
      expect(data.reopenedFromId).toBe(original.id);
      expect(data.incidentId).not.toBe(original.id);

      const next = await incidentOf(data.incidentId);
      expect(next).toMatchObject({
        recipientId: s.recipient.id,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        currentStep: 1,
        timerPhase: "READ",
        reopenedFromId: original.id,
        sourceDeviceId: s.camera.id,
        isTest: true,
        score: 82,
        verification: "OK",
        features: { hipDropSpeed: 1.8, isNoMovement: true },
        configVersion: "cfg-1",
        lateBySec: null,
        outcome: null,
      });
      // 감지 시각은 원래 사건 그대로, 이벤트 ID는 새 값(기기·이벤트 ID 유일 제약)
      expect(next.detectedAt.toISOString()).toBe(original.detectedAt.toISOString());
      expect(next.sourceEventId).not.toBe(original.sourceEventId);
      expect(next.displayNo).not.toBe(original.displayNo);
      expect(next.timerDueAt!.getTime()).toBeGreaterThan(next.stepEnteredAt!.getTime());

      // 감지 카메라 줄(새 이벤트 ID)과 직전 10초 좌표 복사
      const cameras = await db.select().from(incidentDevices).where(eq(incidentDevices.incidentId, next.id));
      expect(cameras).toHaveLength(1);
      expect(cameras[0]).toMatchObject({ deviceId: s.camera.id, eventId: next.sourceEventId, eventType: "FALL_DETECTED", shadowModel: null });
      const clips = await db.select().from(incidentClips).where(eq(incidentClips.incidentId, next.id));
      expect(clips).toHaveLength(1);
      expect(clips[0]).toMatchObject({ deviceId: s.camera.id, fps: 15, frames: [{ t: 0 }, { t: 66 }] });
      expect(await db.select().from(incidentClips).where(eq(incidentClips.incidentId, original.id))).toHaveLength(1);

      // 1차 담당자에게 1단계 알림 한 건, 확인 타이머 메시지
      const sent = await db.select().from(notifications).where(eq(notifications.incidentId, next.id));
      expect(sent.map((n) => [n.userId, n.type, n.step])).toEqual([[s.primary.id, "INCIDENT_STEP", 1]]);
      const timers = (await db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "ESCALATION_TIMER"))).filter(
        (row) => (row.envelope as { incidentId: string | null }).incidentId === next.id,
      );
      expect(timers).toHaveLength(1);

      // 원래 사건: 상태 그대로, 결과 분류 기타, 사건 이력 REOPENED 1줄
      const after = await incidentOf(original.id);
      expect(after).toMatchObject({ status: "DISMISSED", closeMethod: "SCREEN_ONLY", outcome: "OTHER", falseAlarmReason: null, outcomeBy: s.primary.id });
      const events = await eventsOf(original.id, "REOPENED");
      expect(events).toHaveLength(1);
      expect(events[0]!.detail).toMatchObject({ reopenedIncidentId: next.id, reopenedBy: s.primary.id });
      expect(await eventsOf(next.id, "REOPENED")).toHaveLength(0);

      // 커밋 뒤 실시간: 새 사건(새로 생김)과 원래 사건, 새 사건의 사건 모드 시작
      expect(updated.mock.calls.map(([input]) => [(input as { incidentId: string }).incidentId, (input as { isNew: boolean }).isNew])).toEqual([
        [next.id, true],
        [original.id, false],
      ]);
      expect(created).toHaveBeenCalledWith(expect.objectContaining({ incidentId: next.id, recipientId: s.recipient.id, sourceDeviceId: s.camera.id }));
      // 로그에 대상자 이름을 넣지 않습니다.
      expect(lines.join("\n")).not.toContain("가상대상자박순희");
    });

    it("원래 사건과 새 사건이 상세에서 서로 연결되어 보이고, 다시 연 뒤에는 오탐 취소·오탐 뒤 119 신고 버튼이 없다", async () => {
      const s = await setup();
      const original = await makeIncident(s);
      await dismiss(original.id, s.primary);

      // 다시 열기 전: 오탐을 누른 본인과 2차 모두 오탐 취소 시각이 있고, 119 신고는 본인을 뺀 2차만
      const before = await detail(original.id, s.primary);
      expect(before.myPermissions.reopenUntil).not.toBeNull();
      expect(before.myPermissions.call119Until).toBeNull();
      const beforeSecond = await detail(original.id, s.secondary);
      expect(beforeSecond.myPermissions.reopenUntil).toBe(beforeSecond.myPermissions.call119Until);
      expect(beforeSecond.myPermissions.canAct).toBe(true);
      expect((await detail(original.id, s.social)).myPermissions.reopenUntil).toBeNull();
      expect(before.close?.linkedIncidentId).toBeNull();

      const res = await reopen(original.id, s.secondary);
      expect(res.status, res.raw).toBe(201);
      const newId = res.body.data.incidentId as string;

      const origView = await detail(original.id, s.secondary);
      expect(origView.status).toBe("DISMISSED");
      expect(origView.outcome).toBe("OTHER");
      expect(origView.close?.linkedIncidentId).toBe(newId);
      expect(origView.reopenedFromId).toBeNull();
      expect(origView.myPermissions).toMatchObject({ reopenUntil: null, call119Until: null, canAct: false });
      const newView = await detail(newId, s.primary);
      expect(newView).toMatchObject({ status: "NOTIFYING_1ST", reopenedFromId: original.id, close: null });
      expect(newView.myPermissions).toMatchObject({ view: "RESPONSE", canAct: true, reopenUntil: null });

      // 다시 연 원래 사건에는 오탐 뒤 119 신고를 받지 않습니다(새 사건이 체인을 이어 감).
      const call = await request("POST", `/incidents/${original.id}/actions`, s.secondary, { clientRequestId: randomUUID(), actionType: "CALL_119" });
      expect(call.status, call.raw).toBe(409);
      expect(call.body.error?.code).toBe("INCIDENT_ALREADY_CLOSED");
    });

    it("관리자 모의 낙상으로 만든 사건이면 새 사건에도 모의 표시가 남는다", async () => {
      const s = await setup();
      const original = await makeIncident(s, { mockFallScenario: "LYING", mockFallRequestedBy: s.admin.id });
      await dismiss(original.id, s.primary);
      const res = await reopen(original.id, s.primary);
      expect(res.status, res.raw).toBe(201);
      expect(await incidentOf(res.body.data.incidentId)).toMatchObject({ mockFallScenario: original.mockFallScenario, mockFallRequestedBy: s.admin.id });
    });
  });

  // ── 완료 조건 2: 409 ─────────────────────────────────────────────────────
  describe("다시 열 수 없는 경우 (완료 조건 2, 할 일 2·4)", () => {
    it(`오탐 뒤 ${REOPEN}분이 지나면 버튼 시각이 없고 409이며, 아무것도 바뀌지 않는다`, async () => {
      const s = await setup();
      const original = await makeIncident(s);
      await dismiss(original.id, s.primary);
      await rewind(original.id, REOPEN + 1);
      expect((await detail(original.id, s.primary)).myPermissions.reopenUntil).toBeNull();
      expectRefused(await reopen(original.id, s.primary));
      expect(await childrenOf(original.id)).toHaveLength(0);
      expect(await incidentOf(original.id)).toMatchObject({ status: "DISMISSED", outcome: "FALSE_ALARM" });
      expect(await eventsOf(original.id, "REOPENED")).toHaveLength(0);
    });

    it(`${REOPEN}분이 되기 직전에는 받는다`, async () => {
      const s = await setup();
      const original = await makeIncident(s);
      await dismiss(original.id, s.primary);
      await rewind(original.id, REOPEN - 1);
      expect((await reopen(original.id, s.primary)).status).toBe(201);
    });

    it("그 대상자에게 진행 중인 사건이 있으면 409다", async () => {
      const s = await setup();
      const original = await makeIncident(s);
      await dismiss(original.id, s.primary);
      await makeIncident(s, { status: "RECOVERY_PENDING", currentStep: null, timerPhase: null, timerDueAt: null });
      expectRefused(await reopen(original.id, s.primary));
      expect(await childrenOf(original.id)).toHaveLength(0);
    });

    it("이미 다시 연 사건을 또 누르면 409이고, 동시에 두 번 눌러도 새 사건은 하나다", async () => {
      const s = await setup();
      const original = await makeIncident(s);
      await dismiss(original.id, s.primary);
      const [a, b] = await Promise.all([reopen(original.id, s.primary), reopen(original.id, s.secondary)]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      expect(await childrenOf(original.id)).toHaveLength(1);
      expect(await eventsOf(original.id, "REOPENED")).toHaveLength(1);

      // 새 사건이 끝난 뒤에도 원래 사건은 다시 열지 않습니다.
      const child = (await childrenOf(original.id))[0]!;
      await dismiss(child.id, s.primary);
      expectRefused(await reopen(original.id, s.primary));
    });

    it("현장 대응·119 신고로 끝난 사건과 진행 중인 사건은 409다", async () => {
      const s = await setup();
      const onSite = await makeIncident(s);
      const res = await request("POST", `/incidents/${onSite.id}/actions`, s.primary, { clientRequestId: randomUUID(), actionType: "ON_SITE", closeMethod: "VISIT" });
      expect(res.status, res.raw).toBe(200);
      expectRefused(await reopen(onSite.id, s.primary));
      expect((await detail(onSite.id, s.primary)).myPermissions.reopenUntil).toBeNull();

      const s2 = await setup();
      const open = await makeIncident(s2);
      expectRefused(await reopen(open.id, s2.primary));
      expect(await incidentOf(open.id)).toMatchObject({ status: "NOTIFYING_1ST", outcome: null });
    });

    it("1·2차가 아닌 담당자는 403, 배정되지 않은 담당자와 없는 사건은 404, 관리자는 역할로 403이다", async () => {
      const s = await setup();
      const original = await makeIncident(s);
      await dismiss(original.id, s.primary);
      const social = await reopen(original.id, s.social);
      expect([social.status, social.body.error?.code], social.raw).toEqual([403, "INCIDENT_ACTION_NOT_ALLOWED"]);
      const outsider = await reopen(original.id, s.outsider);
      expect([outsider.status, outsider.body.error?.code], outsider.raw).toEqual([404, "RESOURCE_NOT_FOUND"]);
      const byAdmin = await reopen(original.id, s.admin);
      expect(byAdmin.status).toBe(403);
      expect(byAdmin.body.error?.code).toBe("AUTH_ROLE_FORBIDDEN");
      expect((await reopen(randomUUID(), s.primary)).status).toBe(404);
      expect(await childrenOf(original.id)).toHaveLength(0);
    });
  });
});

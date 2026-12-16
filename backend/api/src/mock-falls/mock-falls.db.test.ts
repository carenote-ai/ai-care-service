import { randomBytes, randomUUID } from "node:crypto";
import type { QueueMessage, Role } from "@ai-care/contracts";
import {
  createAuditLog,
  createFieldCipher,
  createLogger,
  FakePushSender,
  includeTestRecords,
  issueAccessToken,
  loadConfig,
  type Logger,
  type SendOpsAlert,
} from "@ai-care/shared";
import { createAuditStore, migrateUp, schema } from "@ai-care/shared/db";
import { createMockLlm } from "@ai-care/shared/documents";
import { createEmergencyCall, emergencyCallPolicyFromConfig, FakeMock119Transport } from "@ai-care/shared/emergency-call";
import {
  createCallCapGate,
  createEscalationPhaseRegistry,
  createEscalationTimerGuard,
  createEscalationTimerHandler,
  createRecheckHandlers,
  createRecheckRequester,
  createStepTimeoutHandlers,
} from "@ai-care/shared/escalation";
import { createHandlerRegistry, createOutbox, processQueueMessage, type ConsumerLoopDeps, type Outbox } from "@ai-care/shared/queue";
import { createMemoryRedisHub } from "@ai-care/shared/realtime";
import { createDailyReportHandler, enqueueDailyReport, mockDailyReportResponder } from "@ai-care/shared/reports";
import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { createDeviceEventService, type DeviceEventsDeps } from "../devices/device-events.service.js";
import { createDeviceTokenVerifier } from "../devices/device-token.js";
import { currentFallConfigResolver } from "../devices/fall-verification.js";
import { buildMockFallEvent } from "./mock-fall-event.js";
import { createMockFallService } from "./mock-falls.service.js";

// 이슈 #415 완료 조건과 명세 F-ADM-05 완료 조건을 실제 PostgreSQL로 확인합니다. `TEST_DB_URL`이 있을 때만 돕니다(packages/shared/db/README.md).
// 모의 낙상은 API로 만들고, 그 뒤 체인은 긴급 워커와 같은 처리기(단계 타이머·재확인·119 접수 공통 함수)를 이 시험에서 직접 돌립니다.
// SQS는 보낸 본문만 모으는 가짜, Redis는 메모리, 119(Discord)는 가짜 웹훅, 운영 알림은 부른 입력만 모으는 가짜입니다. 실제로 밖으로 보내지 않습니다.
// 감지 폰은 붙어 있지 않습니다. 재확인 좌표가 한 번도 오지 않는 것이 실제 운영의 모의 낙상과 같습니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
const SECRET = randomBytes(24).toString("hex");
const SIMULATOR_TOKEN_ID = `seed-device-token-${randomUUID()}`;

const { agencies, auditLogs, devices, emergencyCalls, guardians, incidentDevices, incidentEvents, incidents, notifications, outboxMessages, recipientAssignments, recipients, reports, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;

describe.skipIf(!TEST_DB_URL)("관리자 모의 낙상 (#415, F-ADM-05)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let outbox: Outbox;
  let appOn: FastifyInstance;
  let appOff: FastifyInstance;
  let deviceEventsDeps: DeviceEventsDeps;
  const lines: string[] = [];
  const sent: string[] = [];
  const opsAlerts: unknown[] = [];
  const sendOpsAlert: SendOpsAlert = async (input) => {
    opsAlerts.push(input);
    return { status: "SENT", attempts: 1 };
  };
  const logger = (): Logger => createLogger({ service: "test", write: (line) => void lines.push(line) });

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
    outbox = createOutbox({ db, sqs: { send: async (_queue, body) => void sent.push(body) }, config: config.outbox, logger: logger() });
    deviceEventsDeps = {
      db,
      outbox,
      config,
      resolveFallConfig: currentFallConfigResolver(config),
      verifyDeviceToken: createDeviceTokenVerifier(SECRET),
      sendOpsAlert,
      logger: logger(),
    };
    const mockFalls = (enabled: boolean) => ({ db, jwtSecret: SECRET, enabled, deviceEvents: createDeviceEventService(deviceEventsDeps), logger: logger() });
    appOn = await buildApp({ logger: logger(), checkDatabase: async () => undefined, mockFalls: mockFalls(true), deviceEvents: deviceEventsDeps });
    appOff = await buildApp({ logger: logger(), checkDatabase: async () => undefined, mockFalls: mockFalls(false) });
  });

  afterAll(async () => {
    await appOn?.close();
    await appOff?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
    // 제한 시간은 프로젝트 설정(`vitest.config.ts`, #437)을 따릅니다.
  });

  beforeEach(() => {
    lines.length = 0;
    sent.length = 0;
    opsAlerts.length = 0;
  });

  // ── 자료 ───────────────────────────────────────────────────────────────

  async function createUser(role: Role, agencyId: string | null) {
    const [user] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: "가명사용자",
        phoneEnc: "test-only",
        role,
        status: "ACTIVE",
        agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return user!;
  }

  const tokenOf = (userId: string, role: Role) => issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  interface World {
    adminId: string;
    adminToken: string;
    recipientId: string;
    recipientCode: string;
    first: string;
    second: string;
    simulatorId: string;
    /** 같은 대상자의 실제 카메라(시뮬레이터 아님, 데모 모드 허용 꺼짐) */
    realId: string;
    /** 시뮬레이터 칸은 켜졌지만 "데모 모드 허용"이 꺼진 기기 */
    simulatorDemoOffId: string;
  }

  /** 시험용 가상 대상자(`TEST-` 번호), 1·2차 담당자, 관리자, 시뮬레이터 기기와 실제 카메라. 표에 직접 넣습니다. */
  async function world(options: { recipientStatus?: "ACTIVE" | "INACTIVE"; isGuardianAlertEnabled?: boolean } = {}): Promise<World> {
    const [agency] = await db
      .insert(agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    const recipientCode = `TEST-${randomUUID().slice(0, 8)}`;
    const [recipient] = await db
      .insert(recipients)
      .values({
        recipientCode,
        name: "가명대상자",
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "테스트동",
        addressDetailEnc: "test-only",
        agencyId: agency!.id,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        serviceStartDate: "2026-12-01",
        emergencyContactsEnc: "test-only",
        sleepStart: "22:00",
        sleepEnd: "06:00",
        isGuardianAlertEnabled: options.isGuardianAlertEnabled ?? false,
        status: options.recipientStatus ?? "ACTIVE",
      })
      .returning();
    const first = await createUser("CARE_WORKER", agency!.id);
    const second = await createUser("SOCIAL_WORKER", agency!.id);
    const adminUser = await createUser("ADMIN", null);
    await db.insert(recipientAssignments).values([
      { recipientId: recipient!.id, userId: first.id, alertPriority: 1 },
      { recipientId: recipient!.id, userId: second.id, alertPriority: 2 },
    ]);
    const device = async (label: string, flags: { isSimulator: boolean; isDemoModeAllowed: boolean }, tokenId: string = randomUUID()) => {
      const [row] = await db
        .insert(devices)
        .values({ recipientId: recipient!.id, location: "OTHER", label, status: "ACTIVE", tokenId, appVersion: "0.1.0", floorLineY: "0.8", ...flags })
        .returning({ id: devices.id });
      return row!.id;
    };
    return {
      adminId: adminUser.id,
      adminToken: tokenOf(adminUser.id, "ADMIN"),
      recipientId: recipient!.id,
      recipientCode,
      first: first.id,
      second: second.id,
      simulatorId: await device("시뮬레이터", { isSimulator: true, isDemoModeAllowed: true }, SIMULATOR_TOKEN_ID),
      realId: await device("안방", { isSimulator: false, isDemoModeAllowed: false }),
      simulatorDemoOffId: await device("시뮬레이터2", { isSimulator: true, isDemoModeAllowed: false }),
    };
  }

  const post = (app: FastifyInstance, token: string, body: unknown) =>
    app.inject({ method: "POST", url: "/api/v1/mock-falls", headers: { authorization: `Bearer ${token}` }, payload: body as Record<string, unknown> });
  const targets = (app: FastifyInstance, token: string) => app.inject({ method: "GET", url: "/api/v1/mock-fall-targets", headers: { authorization: `Bearer ${token}` } });

  const incidentsOf = (recipientId: string) => db.select().from(incidents).where(eq(incidents.recipientId, recipientId)).orderBy(asc(incidents.createdAt));
  const incidentOf = async (id: string) => (await db.select().from(incidents).where(eq(incidents.id, id)))[0]!;
  const auditsOf = (deviceId: string) =>
    db.select().from(auditLogs).where(and(eq(auditLogs.action, "ADMIN_MOCK_FALL_TRIGGERED"), eq(auditLogs.targetId, deviceId))).orderBy(asc(auditLogs.createdAt));
  const eventsOf = (incidentId: string) => db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incidentId)).orderBy(asc(incidentEvents.createdAt));

  async function trigger(w: World, scenario: "LYING" | "RECOVER" = "LYING"): Promise<string> {
    const res = await post(appOn, w.adminToken, { deviceId: w.simulatorId, scenario });
    expect(res.statusCode, res.body).toBe(201);
    return (res.json() as { data: { incidentId: string } }).data.incidentId;
  }

  // ── 긴급 워커 (긴급 큐의 타이머 처리기와 같은 조립) ────────────────────────

  function worker() {
    const redis = createMemoryRedisHub().client();
    const requester = createRecheckRequester({ db, redis, push: new FakePushSender(logger()), config, logger: logger() });
    const mock119 = new FakeMock119Transport(logger());
    const emergency = createEmergencyCall({
      policy: emergencyCallPolicyFromConfig(config),
      transport: mock119,
      cipher: createFieldCipher({ kind: "local", service: "worker", key: randomBytes(32) }),
      audit: createAuditLog({ store: createAuditStore(db) }),
      auditTimeoutMs: config.audit.fallback_save_timeout_sec * 1000,
      sendOpsAlert,
      logger: logger(),
      adminWebBaseUrl: "https://admin.example.test",
      // 다른 시험의 접수 기록이 시스템 전체 상한에 걸리지 않게 합니다. 모의 사건도 실제 사건과 똑같이 상한을 셉니다(F-ADM-05 7번).
      gate: createCallCapGate({ alert: { ...config.alert, system_call_max_count: 1000 }, logger: logger(), sendOpsAlert }),
    });
    const registry = createEscalationPhaseRegistry(
      createStepTimeoutHandlers({ alert: config.alert, logger: logger(), requester }),
      createRecheckHandlers({
        config,
        logger: logger(),
        requester,
        sendOpsAlert,
        escalateTo119: async (incident) => {
          await emergency.report(outbox, { incidentId: incident.id, trigger: "NO_RESPONSE" });
        },
      }),
    );
    const deps: ConsumerLoopDeps<unknown> = {
      db,
      sqs: { receive: async () => [], delete: async () => undefined },
      queue: "EMERGENCY",
      handler: createHandlerRegistry({ ESCALATION_TIMER: createEscalationTimerHandler({ db, outbox, registry, sendOpsAlert, logger: logger() }) }),
      logger: logger(),
      shouldProcess: createEscalationTimerGuard(db),
    };
    return {
      mock119,
      /** 이 사건의 가장 최근 타이머 메시지를 처리합니다(SQS 지연이 끝난 것으로 봅니다). */
      async fireLatestTimer(incidentId: string): Promise<string> {
        const rows = await db.select().from(outboxMessages).where(eq(outboxMessages.messageType, "ESCALATION_TIMER")).orderBy(asc(outboxMessages.createdAt));
        const timer = rows.map((row) => row.envelope as QueueMessage).filter((m) => m.incidentId === incidentId).at(-1);
        expect(timer, "타이머 메시지").toBeDefined();
        return processQueueMessage(deps, { sqsMessageId: randomUUID(), receiptHandle: `h-${randomUUID()}`, body: JSON.stringify(timer), receiveCount: 1 });
      },
    };
  }

  /** 1차 확인 → 2차 확인 → 재확인 마감까지 아무도 열지 않고 조치하지 않은 채 타이머를 차례로 처리합니다. 단계마다 "상태를 볼 수 없음"이 되지 않는지 봅니다. */
  async function runChainWithoutResponse(incidentId: string, app: ReturnType<typeof worker>) {
    const phases: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      expect(await app.fireLatestTimer(incidentId)).toBe("PROCESSED");
      await new Promise((resolve) => setTimeout(resolve, 5));
      const incident = await incidentOf(incidentId);
      phases.push(`${incident.status}:${incident.currentStep}:${incident.timerPhase}`);
      expect(incident.timerPhase).not.toBe("UNOBSERVED");
      if (incident.status !== "NOTIFYING_1ST" && incident.status !== "NOTIFYING_2ND") break;
    }
    return phases;
  }

  // ── 목록 ───────────────────────────────────────────────────────────────

  describe("`GET /mock-fall-targets`", () => {
    it("켜진 환경에서는 시뮬레이터이고 데모 모드 허용이 켜진 활성 기기만 대상자 번호와 함께 준다. 대상자 이름은 없다", async () => {
      const w = await world();
      const inactive = await world({ recipientStatus: "INACTIVE" });
      const res = await targets(appOn, w.adminToken);
      expect(res.statusCode).toBe(200);
      const data = (res.json() as { data: { enabled: boolean; devices: Array<{ deviceId: string }> } }).data;
      expect(data.enabled).toBe(true);
      const ids = data.devices.map((d) => d.deviceId);
      expect(ids).toContain(w.simulatorId);
      expect(ids).not.toContain(w.realId);
      expect(ids).not.toContain(w.simulatorDemoOffId);
      expect(ids).not.toContain(inactive.simulatorId);
      expect(data.devices.find((d) => d.deviceId === w.simulatorId)).toEqual({ deviceId: w.simulatorId, label: "시뮬레이터", recipientCode: w.recipientCode, activeIncidentId: null });
      expect(res.body).not.toContain("가명대상자");
    });

    it("끝나지 않은 사건이 있으면 그 사건 ID를 준다", async () => {
      const w = await world();
      const incidentId = await trigger(w, "RECOVER");
      const data = (await targets(appOn, w.adminToken)).json() as { data: { devices: Array<{ deviceId: string; activeIncidentId: string | null }> } };
      expect(data.data.devices.find((d) => d.deviceId === w.simulatorId)?.activeIncidentId).toBe(incidentId);
    });

    it("꺼진 환경에서는 enabled false와 빈 목록이다", async () => {
      const w = await world();
      const res = await targets(appOff, w.adminToken);
      expect(res.json()).toMatchObject({ data: { enabled: false, devices: [] } });
    });

    it("관리자가 아니면 403이다", async () => {
      const w = await world();
      expect((await targets(appOn, tokenOf(w.first, "CARE_WORKER"))).json()).toMatchObject({ error: { code: "AUTH_ROLE_FORBIDDEN" } });
    });
  });

  // ── 만들기 ─────────────────────────────────────────────────────────────

  describe("`POST /mock-falls`: 사건 생성 (완료 조건 2)", () => {
    it("스위치가 켜진 환경에서 관리자가 부르면 시뮬레이터 기기의 대상자에게 사건이 생기고 1차 담당자 알림 단계로 들어간다", async () => {
      const w = await world();
      const res = await post(appOn, w.adminToken, { deviceId: w.simulatorId, scenario: "LYING" });
      expect(res.statusCode).toBe(201);
      const body = res.json() as { data: { incidentId: string; displayNo: string; scenario: string; status: string }; meta: { traceId: string } };
      expect(body.data).toMatchObject({ scenario: "LYING", status: "NOTIFYING_1ST" });
      expect(body.data.displayNo).toMatch(/^FALL-\d{8}-\d{4,}$/);

      const [incident] = await incidentsOf(w.recipientId);
      expect(incident).toMatchObject({
        id: body.data.incidentId,
        displayNo: body.data.displayNo,
        type: "FALL",
        status: "NOTIFYING_1ST",
        escalationMode: "CHAIN",
        currentStep: 1,
        timerPhase: "READ",
        isTest: true,
        verification: "OK",
        mockFallScenario: "LYING",
        mockFallRequestedBy: w.adminId,
        lateBySec: 0,
        traceId: body.meta.traceId,
      });
      expect(incident!.score).toBeGreaterThanOrEqual(config.fall.high_score_threshold);
      // 1차 담당자에게만 단계 알림. 실제 낙상과 같은 경로라 발송 메시지와 확인 타이머가 아웃박스에 있습니다.
      const notes = await db.select().from(notifications).where(eq(notifications.incidentId, incident!.id));
      expect(notes).toEqual([expect.objectContaining({ userId: w.first, type: "INCIDENT_STEP", step: 1, channel: "EMERGENCY" })]);
      const queuedTypes = (await db.select().from(outboxMessages)).filter((row) => (row.envelope as QueueMessage).incidentId === incident!.id).map((row) => row.messageType);
      expect(queuedTypes).toEqual(expect.arrayContaining(["PUSH_SEND", "ESCALATION_TIMER"]));
    });

    it("대상자의 보호자 알림이 켜져 있으면 연결된 보호자에게도 INCIDENT_GUARDIAN 알림이 간다(실제 낙상과 같음, 지금 동작을 고정)", async () => {
      // 운영 대상 기기는 시드 대상자의 시뮬레이터이고 시드는 그 대상자의 보호자 알림을 켜 둡니다(PR #457 검토 중요 3).
      // 안내 문구·명세는 아직 "담당자"만 말하므로, 이 동작을 바꾸거나 문구를 맞추는 것은 사람이 정합니다.
      const w = await world({ isGuardianAlertEnabled: true });
      const guardian = await createUser("GUARDIAN", null);
      await db.insert(guardians).values({ recipientId: w.recipientId, userId: guardian.id, relationship: "자녀", linkedAt: new Date() });
      const incidentId = await trigger(w);
      const notes = await db.select().from(notifications).where(eq(notifications.incidentId, incidentId));
      expect(notes).toHaveLength(2);
      expect(notes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ userId: w.first, type: "INCIDENT_STEP", step: 1 }),
          expect.objectContaining({ userId: guardian.id, type: "INCIDENT_GUARDIAN", step: null }),
        ]),
      );
    });
  });

  describe("`POST /mock-falls`: 거부 (완료 조건 3)", () => {
    it("스위치가 꺼져 있으면 403 MOCK_FALL_DISABLED이고 사건이 생기지 않는다. 감사 로그는 FAILURE", async () => {
      const w = await world();
      const res = await post(appOff, w.adminToken, { deviceId: w.simulatorId, scenario: "LYING" });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: "MOCK_FALL_DISABLED" } });
      expect(await incidentsOf(w.recipientId)).toEqual([]);
      expect(await auditsOf(w.simulatorId)).toEqual([expect.objectContaining({ result: "FAILURE", actorId: w.adminId, detail: expect.objectContaining({ reason: "MOCK_FALL_DISABLED", scenario: "LYING" }) })]);
    });

    it.each([
      ["담당자", "CARE_WORKER"],
      ["보호자", "GUARDIAN"],
    ] as const)("관리자가 아니면(%s) 403 AUTH_ROLE_FORBIDDEN이고 사건과 감사 로그가 생기지 않는다", async (_name, role) => {
      const w = await world();
      const other = await createUser(role, null);
      const res = await post(appOn, tokenOf(other.id, role), { deviceId: w.simulatorId, scenario: "LYING" });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ error: { code: "AUTH_ROLE_FORBIDDEN" } });
      expect(await incidentsOf(w.recipientId)).toEqual([]);
      expect(await auditsOf(w.simulatorId)).toEqual([]);
    });

    it("토큰이 없으면 401이고 사건이 생기지 않는다", async () => {
      const w = await world();
      const res = await appOn.inject({ method: "POST", url: "/api/v1/mock-falls", payload: { deviceId: w.simulatorId, scenario: "LYING" } });
      expect(res.statusCode).toBe(401);
      expect(await incidentsOf(w.recipientId)).toEqual([]);
    });

    it("시뮬레이터 기기가 아니거나(실제 카메라), 데모 모드 허용이 꺼졌거나, 없는 기기이거나, 대상자가 운영 중이 아니면 모두 409 MOCK_FALL_DEVICE_NOT_ALLOWED", async () => {
      const w = await world();
      const inactive = await world({ recipientStatus: "INACTIVE" });
      const missing = randomUUID();
      for (const deviceId of [w.realId, w.simulatorDemoOffId, missing, inactive.simulatorId]) {
        const res = await post(appOn, w.adminToken, { deviceId, scenario: "LYING" });
        expect(res.statusCode, deviceId).toBe(409);
        expect(res.json()).toMatchObject({ error: { code: "MOCK_FALL_DEVICE_NOT_ALLOWED", details: null } });
        expect(await auditsOf(deviceId)).toEqual([expect.objectContaining({ result: "FAILURE", detail: expect.objectContaining({ reason: "MOCK_FALL_DEVICE_NOT_ALLOWED" }) })]);
      }
      expect(await incidentsOf(w.recipientId)).toEqual([]);
      expect(await incidentsOf(inactive.recipientId)).toEqual([]);
    });

    it("그 대상자에게 끝나지 않은 사건이 있으면 409 MOCK_FALL_INCIDENT_IN_PROGRESS(details.incidentId)이고 합치지 않는다", async () => {
      const w = await world();
      const firstId = await trigger(w);
      const res = await post(appOn, w.adminToken, { deviceId: w.simulatorId, scenario: "RECOVER" });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toMatchObject({ error: { code: "MOCK_FALL_INCIDENT_IN_PROGRESS", details: { incidentId: firstId } } });
      expect((await incidentsOf(w.recipientId)).map((i) => i.id)).toEqual([firstId]);
    });

    it.each(["RECOVERY_PENDING", "ESCALATED_119"] as const)("끝나지 않은 사건이 %s여도 거부한다", async (status) => {
      const w = await world();
      const firstId = await trigger(w);
      await db.update(incidents).set({ status, currentStep: null, timerPhase: null, timerDueAt: null }).where(eq(incidents.id, firstId));
      const res = await post(appOn, w.adminToken, { deviceId: w.simulatorId, scenario: "LYING" });
      expect(res.json()).toMatchObject({ error: { code: "MOCK_FALL_INCIDENT_IN_PROGRESS", details: { incidentId: firstId } } });
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
    });

    it("각본이 없거나 다른 값이거나 기기 ID가 UUID가 아니면 400 VALIDATION_FAILED이고 감사 로그를 남기지 않는다", async () => {
      const w = await world();
      for (const body of [{ deviceId: w.simulatorId }, { deviceId: w.simulatorId, scenario: "NONE" }, { deviceId: "simulator", scenario: "LYING" }]) {
        const res = await post(appOn, w.adminToken, body);
        expect(res.statusCode).toBe(400);
        expect(res.json()).toMatchObject({ error: { code: "VALIDATION_FAILED" } });
      }
      expect(await incidentsOf(w.recipientId)).toEqual([]);
      expect(await auditsOf(w.simulatorId)).toEqual([]);
    });

    it("두 요청이 함께 와도 사건은 하나이고 다른 하나는 409다", async () => {
      const w = await world();
      const results = await Promise.all([1, 2].map(() => post(appOn, w.adminToken, { deviceId: w.simulatorId, scenario: "LYING" })));
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      const [incident] = await incidentsOf(w.recipientId);
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      expect(incident!.mockFallScenario).toBe("LYING");
      const audits = await auditsOf(w.simulatorId);
      expect(audits.map((a) => a.result).sort()).toEqual(["FAILURE", "SUCCESS"]);
    });

    it("처리 함수가 기존 사건에 병합하면(동시 요청이 확인을 모두 통과한 경우) 409이고 감사 로그는 FAILURE, 사건 ID는 detail에 넣지 않는다", async () => {
      const w = await world();
      const mergedInto = randomUUID();
      const service = createMockFallService({
        db,
        enabled: true,
        logger: logger(),
        deviceEvents: { receive: async () => ({ statusCode: 201, data: { incidentId: mergedInto, merged: true, incidentMode: true } }) },
      });
      const admin = { userId: w.adminId, role: "ADMIN" as const, status: "ACTIVE" as const, mustChangePassword: false };
      await expect(service.trigger(admin, { deviceId: w.simulatorId, scenario: "LYING" }, "trace-merged")).rejects.toMatchObject({
        code: "MOCK_FALL_INCIDENT_IN_PROGRESS",
        details: { incidentId: mergedInto },
      });
      const [audit] = await auditsOf(w.simulatorId);
      expect(audit).toMatchObject({ result: "FAILURE", traceId: "trace-merged", detail: { scenario: "LYING", reason: "MOCK_FALL_INCIDENT_IN_PROGRESS", traceId: "trace-merged" } });
      expect(audit!.detail).not.toHaveProperty("incidentId");
    });

    it.each([
      ["체인이 도는 실제 사건(NOTIFYING_1ST)", "CHAIN"],
      ["누움 확인 사건(LYING_LONG, 체인 아님)", "CONFIRM_ONLY"],
    ] as const)("사전 확인 뒤 %s이 생기면 처리 함수가 잠금 안에서 거부하고 아무것도 쓰지 않는다", async (_name, mode) => {
      // 서비스의 사전 확인과 `receive()` 사이에 같은 대상자의 실제 사건이 생긴 경우(PR #457 검토 사소 1). 사전 확인을 건너뛰려고 처리 함수를 직접 부릅니다.
      const w = await world();
      const realId = await trigger(w);
      await db
        .update(incidents)
        .set({ mockFallScenario: null, mockFallRequestedBy: null, isTest: false, ...(mode === "CONFIRM_ONLY" ? { type: "LYING_LONG", escalationMode: "CONFIRM_ONLY" } : {}) })
        .where(eq(incidents.id, realId));
      const before = await incidentOf(realId);
      const devicesBefore = await db.select().from(incidentDevices).where(eq(incidentDevices.incidentId, realId));
      const notesBefore = await db.select().from(notifications).where(eq(notifications.incidentId, realId));
      const service = createDeviceEventService(deviceEventsDeps);
      const result = await service.receive(
        { id: w.simulatorId, recipientId: w.recipientId, label: "시뮬레이터", isDemoModeAllowed: true },
        buildMockFallEvent({ now: new Date() }),
        "trace-race",
        { mockFall: { scenario: "LYING", requestedBy: w.adminId } },
      );
      expect(result).toMatchObject({ mockFallRefused: true, data: { incidentId: realId, merged: false } });
      expect(await incidentsOf(w.recipientId)).toHaveLength(1);
      const after = await incidentOf(realId);
      expect({ status: after.status, escalationMode: after.escalationMode, mockFallScenario: after.mockFallScenario }).toEqual({
        status: before.status,
        escalationMode: before.escalationMode,
        mockFallScenario: null,
      });
      expect(await db.select().from(incidentDevices).where(eq(incidentDevices.incidentId, realId))).toHaveLength(devicesBefore.length);
      expect(await db.select().from(notifications).where(eq(notifications.incidentId, realId))).toHaveLength(notesBefore.length);
    });

    it("처리 함수가 잠금 안에서 거부하면 서비스는 409이고 감사 로그는 FAILURE다", async () => {
      const w = await world();
      const otherId = randomUUID();
      const service = createMockFallService({
        db,
        enabled: true,
        logger: logger(),
        deviceEvents: { receive: async () => ({ statusCode: 201, data: { incidentId: otherId, merged: false, incidentMode: true }, mockFallRefused: true }) },
      });
      const admin = { userId: w.adminId, role: "ADMIN" as const, status: "ACTIVE" as const, mustChangePassword: false };
      await expect(service.trigger(admin, { deviceId: w.simulatorId, scenario: "LYING" }, "trace-refused")).rejects.toMatchObject({
        code: "MOCK_FALL_INCIDENT_IN_PROGRESS",
        details: { incidentId: otherId },
      });
      expect(await auditsOf(w.simulatorId)).toEqual([expect.objectContaining({ result: "FAILURE", detail: expect.objectContaining({ reason: "MOCK_FALL_INCIDENT_IN_PROGRESS" }) })]);
    });

    it("사건을 만든 뒤 요약 조회가 실패해도 감사 로그 SUCCESS는 남는다", async () => {
      // 사건과 알림은 이미 커밋됐으므로 누가 눌렀는지가 먼저 남아야 합니다(PR #457 검토 사소 2).
      const w = await world();
      const missingIncident = randomUUID();
      const service = createMockFallService({
        db,
        enabled: true,
        logger: logger(),
        deviceEvents: { receive: async () => ({ statusCode: 201, data: { incidentId: missingIncident, merged: false, incidentMode: true } }) },
      });
      const admin = { userId: w.adminId, role: "ADMIN" as const, status: "ACTIVE" as const, mustChangePassword: false };
      await expect(service.trigger(admin, { deviceId: w.simulatorId, scenario: "RECOVER" }, "trace-summary")).rejects.toThrow();
      expect(await auditsOf(w.simulatorId)).toEqual([
        expect.objectContaining({ result: "SUCCESS", traceId: "trace-summary", detail: expect.objectContaining({ scenario: "RECOVER", incidentId: missingIncident }) }),
      ]);
    });
  });

  // ── 모의 표시와 빼는 곳 ─────────────────────────────────────────────────

  describe("모의 표시와 일일 리포트·통계 (완료 조건 4)", () => {
    it("만든 사건에 테스트 표시와 모의 표시가 있어 통계(테스트 제외 기본)에서 빠진다", async () => {
      const w = await world();
      const incident = await incidentOf(await trigger(w, "RECOVER"));
      expect(incident).toMatchObject({ isTest: true, mockFallScenario: "RECOVER", mockFallRequestedBy: w.adminId });
      // 통계와 관리자 개요는 테스트 사건을 기본으로 뺍니다(규약 5-3, `includeTestRecords`). 통계 API(F-MON-04)는 아직 없어 규칙 자체를 확인합니다.
      expect(includeTestRecords(undefined, "stats")).toBe(false);
    });

    it("일일 리포트의 사건 자료에 넣지 않고, 같은 날 실제 사건만 넣는다", async () => {
      const w = await world();
      const mockId = await trigger(w, "RECOVER");
      const mock = await incidentOf(mockId);
      // 모의 사건을 끝내고 같은 날 실제 사건 하나를 둡니다(조치로 끝난 사건).
      await db.update(incidents).set({ status: "RESOLVED", closeMethod: "VISIT", closedAt: new Date(), currentStep: null, timerPhase: null, timerDueAt: null }).where(eq(incidents.id, mockId));
      const [real] = await db
        .insert(incidents)
        .values({
          displayNo: `FALL-20261209-${randomUUID().slice(0, 8)}`,
          recipientId: w.recipientId,
          type: "FALL",
          status: "DISMISSED",
          escalationMode: "CHAIN",
          isTest: false,
          traceId: randomUUID(),
          sourceEventId: randomUUID(),
          detectedAt: mock.detectedAt,
          receivedAt: mock.detectedAt,
          closedAt: new Date(),
          closeMethod: "SCREEN_ONLY",
        })
        .returning();
      const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul" }).format(mock.detectedAt);
      sent.length = 0;
      await enqueueDailyReport(outbox, { recipientId: w.recipientId, date, traceId: randomUUID() });
      const handler = createDailyReportHandler({ db, llm: createMockLlm({ DAILY_REPORT: mockDailyReportResponder }), generateRetryCount: config.report.generate_retry_count, logger: logger() });
      for (const body of sent.filter((b) => (JSON.parse(b) as QueueMessage).type === "REPORT_GENERATE")) {
        await processQueueMessage({ db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger: logger() }, { sqsMessageId: randomUUID(), receiptHandle: "h", body, receiveCount: 1 });
      }
      const [report] = await db.select().from(reports).where(and(eq(reports.recipientId, w.recipientId), eq(reports.type, "DAILY")));
      const content = JSON.stringify(report!.content);
      expect(content).toContain(real!.id);
      expect(content).not.toContain(mockId);
      expect(content).not.toContain(mock.displayNo);
    });

    it("모의 사건만 있는 날은 사건 자료가 없어 일일 리포트를 만들지 않는다", async () => {
      const w = await world();
      const mock = await incidentOf(await trigger(w, "RECOVER"));
      const date = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul" }).format(mock.detectedAt);
      sent.length = 0;
      await enqueueDailyReport(outbox, { recipientId: w.recipientId, date, traceId: randomUUID() });
      const handler = createDailyReportHandler({ db, llm: createMockLlm({ DAILY_REPORT: mockDailyReportResponder }), generateRetryCount: config.report.generate_retry_count, logger: logger() });
      for (const body of sent.filter((b) => (JSON.parse(b) as QueueMessage).type === "REPORT_GENERATE")) {
        await processQueueMessage({ db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger: logger() }, { sqsMessageId: randomUUID(), receiptHandle: "h", body, receiveCount: 1 });
      }
      expect(await db.select().from(reports).where(eq(reports.recipientId, w.recipientId))).toEqual([]);
    });
  });

  // ── 감사 로그와 토큰 ────────────────────────────────────────────────────

  describe("감사 로그와 기기 토큰 (완료 조건 5)", () => {
    it("관리자·기기 ID·각본·사건 ID·추적 ID가 감사 로그에 남고, 응답·로그에 기기 토큰과 서명 비밀값이 없다", async () => {
      const w = await world();
      const res = await post(appOn, w.adminToken, { deviceId: w.simulatorId, scenario: "LYING" });
      const body = res.json() as { data: { incidentId: string }; meta: { traceId: string } };
      const audits = await auditsOf(w.simulatorId);
      expect(audits).toEqual([
        expect.objectContaining({
          actorType: "USER",
          actorId: w.adminId,
          action: "ADMIN_MOCK_FALL_TRIGGERED",
          targetType: "DEVICE",
          targetId: w.simulatorId,
          result: "SUCCESS",
          traceId: body.meta.traceId,
          detail: { scenario: "LYING", incidentId: body.data.incidentId, traceId: body.meta.traceId },
        }),
      ]);
      // 응답은 사건 ID·번호·각본·상태뿐입니다. 기기 토큰 식별자, 서명 비밀값, 특징값·좌표가 없습니다.
      expect(Object.keys(body.data).sort()).toEqual(["displayNo", "incidentId", "scenario", "status"]);
      for (const text of [res.body, ...lines]) {
        expect(text).not.toContain(SIMULATOR_TOKEN_ID);
        expect(text).not.toContain(SECRET);
        expect(text).not.toContain("hipDropSpeed");
      }
      expect(lines.some((line) => line.includes("관리자 모의 낙상을 보냄"))).toBe(true);
    });
  });

  // ── 체인 ───────────────────────────────────────────────────────────────

  describe("긴급 체인이 실제 사건과 같은 경로로 돈다 (F-ADM-05 완료 조건 3)", () => {
    it("LYING: 1차 무응답 → 2차 무응답 → 재확인이 위험 지속 → 119(모의) 접수 1건, Discord 메시지 첫머리는 [모의 낙상]. 좌표 없이도 '상태를 볼 수 없음'이 되지 않는다", async () => {
      const w = await world();
      const incidentId = await trigger(w, "LYING");
      const app = worker();
      const phases = await runChainWithoutResponse(incidentId, app);
      expect(phases.slice(0, 2)).toEqual(["NOTIFYING_2ND:2:READ", "NOTIFYING_2ND:2:RECHECK"]);
      const incident = await incidentOf(incidentId);
      expect(incident).toMatchObject({ status: "ESCALATED_119", recheckResult: "DANGER_PERSISTS" });
      expect(await db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId))).toEqual([expect.objectContaining({ trigger: "NO_RESPONSE" })]);
      expect(app.mock119.sent).toHaveLength(1);
      expect(app.mock119.sent[0]!.startsWith("[모의 낙상] [모의 119 신고]")).toBe(true);
      expect(app.mock119.sent[0]).toContain(incident.displayNo);
      // 1·2차 담당자 모두 단계 알림을 받았습니다.
      const notes = await db.select().from(notifications).where(and(eq(notifications.incidentId, incidentId), eq(notifications.type, "INCIDENT_STEP")));
      expect(new Set(notes.map((n) => `${n.userId}:${n.step}`))).toEqual(new Set([`${w.first}:1`, `${w.second}:2`]));
      // 재확인 결과는 각본으로 판정했고, 좌표를 다시 요청하는 판정 불가가 없습니다.
      const events = await eventsOf(incidentId);
      expect(events.filter((e) => e.kind === "RECHECK").map((e) => e.detail)).toEqual([expect.objectContaining({ result: "DANGER_PERSISTS", reason: "MOCK_FALL_SCENARIO", isAutoCallEligible: true })]);
      expect(events.some((e) => e.kind === "UNOBSERVED")).toBe(false);
    });

    it("RECOVER: 1·2차 무응답 → 재확인이 회복 → 119 없이 회복 확인 대기", async () => {
      const w = await world();
      const incidentId = await trigger(w, "RECOVER");
      const app = worker();
      await runChainWithoutResponse(incidentId, app);
      const incident = await incidentOf(incidentId);
      expect(incident).toMatchObject({ status: "RECOVERY_PENDING", recheckResult: "RECOVERED", timerPhase: "RECOVERY_RENOTICE" });
      expect(await db.select().from(emergencyCalls).where(eq(emergencyCalls.incidentId, incidentId))).toEqual([]);
      expect(app.mock119.sent).toEqual([]);
      const events = await eventsOf(incidentId);
      expect(events.filter((e) => e.kind === "RECHECK").map((e) => e.detail)).toEqual([expect.objectContaining({ result: "RECOVERED", reason: "MOCK_FALL_SCENARIO" })]);
      expect(events.some((e) => e.kind === "UNOBSERVED")).toBe(false);
    });

    it("실제 낙상(모의 표시 없음)의 재확인은 그대로 좌표로 판정해, 좌표가 없으면 판정 불가로 새 좌표를 요청한다", async () => {
      const w = await world();
      const incidentId = await trigger(w, "LYING");
      // 모의 표시만 지운 사건 = 같은 기기에서 온 실제 낙상과 같습니다.
      await db.update(incidents).set({ mockFallScenario: null, mockFallRequestedBy: null }).where(eq(incidents.id, incidentId));
      const app = worker();
      await runChainWithoutResponse(incidentId, app);
      const incident = await incidentOf(incidentId);
      expect(incident).toMatchObject({ status: "NOTIFYING_2ND", timerPhase: "RECHECK" });
      const recheck = (await eventsOf(incidentId)).filter((e) => e.kind === "RECHECK");
      expect(recheck.map((e) => (e.detail as { result: string }).result)).toEqual(["UNKNOWN"]);
      expect(app.mock119.sent).toEqual([]);
    });
  });
});

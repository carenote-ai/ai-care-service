import { randomBytes, randomUUID } from "node:crypto";
import { CURRENT_TERMS_VERSION, GuardianInviteCreateResponse, GuardianInviteListItem, GuardianLinkResponse, RecipientGuardian } from "@ai-care/contracts";
import { createFieldCipher, createLogger, issueAccessToken, loadConfig } from "@ai-care/shared";
import { migrateUp, schema } from "@ai-care/shared/db";
import { createOutbox } from "@ai-care/shared/queue";
import { createMemoryRedisHub } from "@ai-care/shared/realtime";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../app.js";
import { assertRecipientAccess, canAccessRecipient } from "../auth/assignment.js";

// 이슈 #119(보호자 초대·연결과 초대 코드 가입)와 #1002(로그인한 보호자의 추가 연결)의 완료 조건을 실제 PostgreSQL로 확인합니다(`TEST_DB_URL`이 있을 때만 돕니다).
// 이름·전화번호·로그인 ID·비밀번호는 모두 가상 값입니다.

const TEST_DB_URL = process.env.TEST_DB_URL;
const config = loadConfig();
// 가입을 여러 번 하는 시험이라 요청 횟수 제한(#641)은 사실상 끕니다. 제한 자체는 `signup-rate-limit.test.ts`와 아래 "가입 요청 횟수 제한"에서 봅니다.
const NO_SIGNUP_RATE_LIMIT = { redis: createMemoryRedisHub().client(), perMin: Number.MAX_SAFE_INTEGER, redisTimeoutSec: 1 };
const SECRET = randomBytes(24).toString("hex");
const { agencies, auditLogs, guardianInvites, guardians, recipientAssignments, recipients, users } = schema;
type Db = ReturnType<typeof drizzle<typeof schema>>;
type Role = (typeof users.$inferInsert)["role"];

const PASSWORD = "demoPass123";
const PHONE = "010-9999-0119";
const NAME = "가상보호자이름";

describe.skipIf(!TEST_DB_URL)("보호자 초대·연결·가입 (#119)", () => {
  let dbName: string;
  let pool: pg.Pool;
  let db: Db;
  let app: FastifyInstance;
  let agencyId: string;
  let adminId: string;
  let adminToken: string;
  const logLines: string[] = [];
  const cipher = createFieldCipher({ kind: "local", service: "api", key: randomBytes(32) });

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
    const logger = createLogger({ service: "test", level: "debug", write: (line) => void logLines.push(line) });
    const outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger });
    app = await buildApp({
      logger,
      checkDatabase: async () => undefined,
      auth: { db, config, jwtSecret: SECRET, webOrigins: [], secureCookie: true, logger },
      signup: { db, cipher, outbox, logger, jwtSecret: SECRET, rateLimit: NO_SIGNUP_RATE_LIMIT },
      recipients: { db, config, cipher, outbox, jwtSecret: SECRET },
      guardians: { db, config, logger, jwtSecret: SECRET },
    });
    adminId = (await makeUser("ADMIN")).id;
    adminToken = tokenOf(adminId, "ADMIN");
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    const admin = new pg.Client({ connectionString: TEST_DB_URL });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin.end();
  });

  beforeEach(() => {
    logLines.length = 0;
  });

  // ── 도우미 ─────────────────────────────────────────────────────────────
  const tokenOf = (userId: string, role: Role) =>
    issueAccessToken({ userId, role }, { secret: SECRET, ttlMin: config.auth.access_token_ttl_min }).token;

  async function makeUser(role: Role) {
    const [row] = await db
      .insert(users)
      .values({
        loginId: `u-${randomUUID()}@example.test`,
        passwordHash: "argon2id$test",
        name: `가상${role}`,
        phoneEnc: "test-only",
        role,
        status: "ACTIVE",
        agencyId: null,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return row!;
  }

  async function makeRecipient(): Promise<string> {
    const [row] = await db
      .insert(recipients)
      .values({
        recipientCode: `RC-${randomBytes(4).toString("hex").toUpperCase()}`,
        name: "가상대상자",
        birthDate: "1940-01-01",
        gender: "F",
        addressRegion: "서울특별시 종로구 가상동",
        addressDetailEnc: await cipher.encrypt("address", "가상로 1"),
        phoneEnc: await cipher.encrypt("phone", "010-9999-0001"),
        agencyId,
        careGroup: "GENERAL",
        benefitType: "BASIC",
        isSpecializedSupport: false,
        emergencyContactsEnc: "test-only",
        isGuardianAlertEnabled: false,
        status: "ACTIVE",
        serviceStartDate: "2026-12-01",
        sleepStart: "22:00",
        sleepEnd: "06:00",
      })
      .returning({ id: recipients.id });
    return row!.id;
  }

  const call = (method: "GET" | "POST" | "DELETE", path: string, token: string | null = adminToken, payload?: Record<string, unknown>) =>
    app.inject({
      method,
      url: `/api/v1${path}`,
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
      ...(payload ? { payload } : {}),
    });

  async function issue(recipientId: string): Promise<GuardianInviteCreateResponse> {
    const res = await call("POST", `/recipients/${recipientId}/guardian-invites`);
    expect(res.statusCode).toBe(201);
    return GuardianInviteCreateResponse.parse(res.json().data);
  }

  const signupBody = (inviteCode: string, overrides: Record<string, unknown> = {}) => ({
    role: "GUARDIAN",
    inviteCode,
    loginId: `guardian-${randomUUID()}@example.test`,
    password: PASSWORD,
    name: NAME,
    phone: PHONE,
    relationship: "자녀",
    termsVersion: CURRENT_TERMS_VERSION,
    isTermsAgreed: true,
    isPrivacyAgreed: true,
    ...overrides,
  });
  const signup = (body: Record<string, unknown>) => call("POST", "/users", null, body);

  /** 발급 → 가입까지 해서 연결된 보호자를 만듭니다. */
  async function linkGuardian(recipientId: string) {
    const invite = await issue(recipientId);
    const res = await signup(signupBody(invite.code));
    expect(res.statusCode).toBe(201);
    const userId = res.json().data.id as string;
    const [row] = await db.select().from(guardians).where(eq(guardians.userId, userId));
    return { userId, guardianId: row!.id, invite, token: tokenOf(userId, "GUARDIAN") };
  }

  const userCount = async (loginId: string) => (await db.select({ id: users.id }).from(users).where(eq(users.loginId, loginId))).length;
  const auditOf = (recipientId: string, action: string) =>
    db.select().from(auditLogs).where(and(eq(auditLogs.targetId, recipientId), eq(auditLogs.action, action)));

  // ── 초대 코드 발급·목록·취소 ───────────────────────────────────────────

  describe("초대 코드", () => {
    it("만들면 코드와 72시간 뒤 만료 시각이 오고, DB에는 해시만 있으며, 응답을 저장하지 않게 한다", async () => {
      const recipientId = await makeRecipient();
      const res = await call("POST", `/recipients/${recipientId}/guardian-invites`);
      expect(res.statusCode).toBe(201);
      expect(res.headers["cache-control"]).toBe("no-store");
      const { inviteId, code, expiresAt } = res.json().data as GuardianInviteCreateResponse;
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
      const raw = await pool.query("SELECT *, extract(epoch FROM expires_at - created_at)::int AS ttl_sec FROM guardian_invites WHERE id = $1", [inviteId]);
      expect(raw.rows[0]).toMatchObject({ recipient_id: recipientId, created_by: adminId, used_at: null, cancelled_at: null, ttl_sec: 72 * 3600 });
      expect(new Date(expiresAt).getTime()).toBe(raw.rows[0].expires_at.getTime());
      const stored = JSON.stringify(raw.rows[0]);
      expect(stored).not.toContain(code);
      expect(stored).not.toContain(code.replaceAll("-", ""));
    });

    it("목록은 최신순이고 상태를 보이며, 코드나 해시는 싣지 않는다. 새로 만들어도 앞의 코드는 대기로 남는다", async () => {
      const recipientId = await makeRecipient();
      const expired = await issue(recipientId);
      const cancelled = await issue(recipientId);
      const used = await issue(recipientId);
      const first = await issue(recipientId);
      const second = await issue(recipientId);
      await db.update(guardianInvites).set({ expiresAt: sql`now() - interval '1 second'` }).where(eq(guardianInvites.id, expired.inviteId));
      expect((await call("DELETE", `/guardian-invites/${cancelled.inviteId}`)).statusCode).toBe(204);
      expect((await signup(signupBody(used.code))).statusCode).toBe(201);

      const seen: GuardianInviteListItem[] = [];
      let cursor: string | null = null;
      do {
        const res = await call("GET", `/recipients/${recipientId}/guardian-invites?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        expect(res.statusCode).toBe(200);
        expect(res.body).not.toContain("code");
        seen.push(...GuardianInviteListItem.array().parse(res.json().data));
        cursor = res.json().meta.nextCursor;
      } while (cursor);
      expect(seen.map((i) => [i.id, i.status])).toEqual([
        [second.inviteId, "PENDING"],
        [first.inviteId, "PENDING"],
        [used.inviteId, "USED"],
        [cancelled.inviteId, "CANCELLED"],
        [expired.inviteId, "EXPIRED"],
      ]);
      expect(Object.keys(seen[0]!).sort()).toEqual(["cancelledAt", "createdAt", "expiresAt", "id", "status", "usedAt"]);
    });

    it("취소한 코드로 가입하면 409 `REGISTRATION_CODE_EXPIRED`이고 계정이 생기지 않는다. 다시 취소해도 204", async () => {
      const invite = await issue(await makeRecipient());
      expect((await call("DELETE", `/guardian-invites/${invite.inviteId}`)).statusCode).toBe(204);
      const [before] = await db.select().from(guardianInvites).where(eq(guardianInvites.id, invite.inviteId));
      expect((await call("DELETE", `/guardian-invites/${invite.inviteId}`)).statusCode).toBe(204);
      const [after] = await db.select().from(guardianInvites).where(eq(guardianInvites.id, invite.inviteId));
      expect(after!.cancelledAt).toEqual(before!.cancelledAt);
      const body = signupBody(invite.code);
      const res = await signup(body);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("REGISTRATION_CODE_EXPIRED");
      expect(await userCount(body.loginId as string)).toBe(0);
    });

    it("쓴 코드는 취소할 수 없고(409 `REGISTRATION_CODE_USED`), 없는 코드·대상자는 404", async () => {
      const { invite } = await linkGuardian(await makeRecipient());
      const res = await call("DELETE", `/guardian-invites/${invite.inviteId}`);
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("REGISTRATION_CODE_USED");
      expect((await call("DELETE", `/guardian-invites/${randomUUID()}`)).statusCode).toBe(404);
      for (const path of ["guardian-invites", "guardians"]) {
        expect((await call("GET", `/recipients/${randomUUID()}/${path}`)).statusCode).toBe(404);
      }
      expect((await call("POST", `/recipients/${randomUUID()}/guardian-invites`)).statusCode).toBe(404);
    });

    it("배정되지 않은 사회복지사는 403 RECIPIENT_NOT_ASSIGNED, 생활지원사(배정돼도)·보호자는 403 AUTH_ROLE_FORBIDDEN, 로그인하지 않으면 401 (#958)", async () => {
      const recipientId = await makeRecipient();
      const { invite, guardianId, token } = await linkGuardian(recipientId);
      const socialWorker = await makeUser("SOCIAL_WORKER");
      const careWorker = await makeUser("CARE_WORKER");
      await db.insert(recipientAssignments).values({ recipientId, userId: careWorker.id, alertPriority: null });
      const calls = [
        ["POST", `/recipients/${recipientId}/guardian-invites`],
        ["GET", `/recipients/${recipientId}/guardian-invites`],
        ["DELETE", `/guardian-invites/${invite.inviteId}`],
        ["GET", `/recipients/${recipientId}/guardians`],
        ["DELETE", `/guardians/${guardianId}`],
      ] as const;
      for (const [method, path] of calls) {
        const unassigned = await call(method, path, tokenOf(socialWorker.id, "SOCIAL_WORKER"));
        expect([unassigned.statusCode, unassigned.json().error.code], `${method} ${path}`).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
        for (const t of [tokenOf(careWorker.id, "CARE_WORKER"), token]) {
          const res = await call(method, path, t);
          expect(res.statusCode, `${method} ${path}`).toBe(403);
          expect(res.json().error.code).toBe("AUTH_ROLE_FORBIDDEN");
        }
        expect((await call(method, path, null)).statusCode, `${method} ${path}`).toBe(401);
      }
      // 아무것도 바뀌지 않았다
      const [inviteRow] = await db.select().from(guardianInvites).where(eq(guardianInvites.id, invite.inviteId));
      expect(inviteRow!.cancelledAt).toBeNull();
      const [guardianRow] = await db.select().from(guardians).where(eq(guardians.id, guardianId));
      expect(guardianRow!.unlinkedAt).toBeNull();
      // 사회복지사에게는 없는 초대·연결도 배정 안 됨과 같게 답한다
      for (const path of [`/guardian-invites/${randomUUID()}`, `/guardians/${randomUUID()}`]) {
        const res = await call("DELETE", path, tokenOf(socialWorker.id, "SOCIAL_WORKER"));
        expect([res.statusCode, res.json().error.code], path).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
      }
    });

    it("배정된 사회복지사는 다섯 경로를 모두 쓰고, 해제 감사 로그에 역할이 남는다. 다른 대상자의 초대·연결은 403 (F-RCP-04, #958)", async () => {
      const recipientId = await makeRecipient();
      const other = await makeRecipient();
      const worker = await makeUser("SOCIAL_WORKER");
      await db.insert(recipientAssignments).values({ recipientId, userId: worker.id, alertPriority: null });
      const swToken = tokenOf(worker.id, "SOCIAL_WORKER");

      const issued = await call("POST", `/recipients/${recipientId}/guardian-invites`, swToken);
      expect(issued.statusCode).toBe(201);
      const invite = GuardianInviteCreateResponse.parse(issued.json().data);
      const invites = await call("GET", `/recipients/${recipientId}/guardian-invites`, swToken);
      expect(invites.statusCode).toBe(200);
      expect((invites.json().data as { id: string }[]).map((item) => item.id)).toEqual([invite.inviteId]);
      expect((await call("DELETE", `/guardian-invites/${invite.inviteId}`, swToken)).statusCode).toBe(204);

      const linked = await linkGuardian(recipientId);
      const list = await call("GET", `/recipients/${recipientId}/guardians`, swToken);
      expect(list.statusCode).toBe(200);
      expect((list.json().data as { id: string }[]).map((g) => g.id)).toEqual([linked.guardianId]);
      expect((await call("DELETE", `/guardians/${linked.guardianId}`, swToken)).statusCode).toBe(204);
      const [unlinked] = await auditOf(recipientId, "GUARDIAN_UNLINKED");
      expect(unlinked).toMatchObject({ actorType: "USER", actorId: worker.id, detail: { guardianId: linked.guardianId, actorRole: "SOCIAL_WORKER" } });

      // 배정되지 않은 다른 대상자
      const otherInvite = await issue(other);
      const otherGuardian = await linkGuardian(other);
      for (const [method, path] of [
        ["POST", `/recipients/${other}/guardian-invites`],
        ["GET", `/recipients/${other}/guardian-invites`],
        ["DELETE", `/guardian-invites/${otherInvite.inviteId}`],
        ["GET", `/recipients/${other}/guardians`],
        ["DELETE", `/guardians/${otherGuardian.guardianId}`],
      ] as const) {
        const res = await call(method, path, swToken);
        expect([res.statusCode, res.json().error.code], `${method} ${path}`).toEqual([403, "RECIPIENT_NOT_ASSIGNED"]);
      }
    });
  });

  // ── 보호자 가입 ────────────────────────────────────────────────────────

  describe("보호자 가입 `POST /users`", () => {
    it("유효한 코드로 가입하면 대상자와 연결된 `ACTIVE` 보호자가 생기고, 바로 로그인된다", async () => {
      const recipientId = await makeRecipient();
      const invite = await issue(recipientId);
      // 손으로 옮겨 적을 때처럼 소문자와 빈칸을 섞습니다.
      const body = signupBody(` ${invite.code.toLowerCase().replaceAll("-", " ")} `);
      const res = await signup(body);
      expect(res.statusCode).toBe(201);
      expect(res.json().data).toEqual({ id: expect.any(String), status: "ACTIVE" });
      const userId = res.json().data.id as string;

      const [user] = await db.select().from(users).where(eq(users.id, userId));
      expect(user).toMatchObject({ role: "GUARDIAN", status: "ACTIVE", agencyId: null, termsVersion: CURRENT_TERMS_VERSION });
      expect(user!.passwordHash.startsWith("$argon2id$")).toBe(true);
      expect(await cipher.decrypt("phone", user!.phoneEnc)).toBe(PHONE);
      const links = await db.select().from(guardians).where(eq(guardians.userId, userId));
      expect(links).toHaveLength(1);
      expect(links[0]).toMatchObject({ recipientId, relationship: "자녀", unlinkedAt: null });
      const [used] = await db.select().from(guardianInvites).where(eq(guardianInvites.id, invite.inviteId));
      expect(used).toMatchObject({ usedByUserId: userId, usedAt: expect.any(Date) });

      const login = await call("POST", "/auth/sessions", null, { loginId: body.loginId, password: PASSWORD, clientType: "CARE_APP" });
      expect(login.statusCode).toBe(200);
      expect(login.json().data.accountStatus).toBe("ACTIVE");
      const home = await call("GET", "/recipients", login.json().data.accessToken);
      expect((home.json().data as { id: string }[]).map((r) => r.id)).toEqual([recipientId]);

      const list = await call("GET", `/recipients/${recipientId}/guardians`);
      const [item] = RecipientGuardian.array().parse(list.json().data);
      expect(item).toEqual({ id: links[0]!.id, userId, name: NAME, relationship: "자녀", linkedAt: expect.any(String) });
    });

    it("쓴 코드는 409 `REGISTRATION_CODE_USED`, 만료된 코드와 없는 코드는 409 `REGISTRATION_CODE_EXPIRED`이고 계정이 생기지 않는다", async () => {
      const recipientId = await makeRecipient();
      const used = await linkGuardian(recipientId);
      const expired = await issue(recipientId);
      await db.update(guardianInvites).set({ expiresAt: sql`now()` }).where(eq(guardianInvites.id, expired.inviteId));
      for (const [code, expected] of [
        [used.invite.code, "REGISTRATION_CODE_USED"],
        [expired.code, "REGISTRATION_CODE_EXPIRED"],
        ["ABCD-EFGH-JKMN", "REGISTRATION_CODE_EXPIRED"],
      ] as const) {
        const body = signupBody(code);
        const res = await signup(body);
        expect(res.statusCode).toBe(409);
        expect(res.json().error).toMatchObject({ code: expected });
        expect(res.body).not.toContain(code);
        expect(await userCount(body.loginId as string)).toBe(0);
      }
    });

    it("코드 없이 `role: GUARDIAN`이면 400이고 계정이 생기지 않는다. 코드 모양이 다르거나 담당자 역할에 코드를 실어도 400", async () => {
      const invite = await issue(await makeRecipient());
      const withoutCode: Record<string, unknown> = signupBody(invite.code);
      delete withoutCode.inviteCode;
      const bodies: Record<string, unknown>[] = [
        withoutCode,
        signupBody(""),
        signupBody("ABCD-EFGH"),
        signupBody("ABCD-EFGH-JKM0"),
        signupBody(invite.code, { role: "CARE_WORKER", agencyId }),
        signupBody(invite.code, { role: "ADMIN" }),
        signupBody(invite.code, { relationship: " " }),
        signupBody(invite.code, { isPrivacyAgreed: false }),
      ];
      for (const body of bodies) {
        const res = await signup(body);
        expect(res.statusCode).toBe(400);
        expect(res.json().error.code).toBe("VALIDATION_FAILED");
        expect(await userCount(body.loginId as string)).toBe(0);
      }
      expect((await signup(withoutCode)).json().error.details.fields).toContainEqual(expect.objectContaining({ field: "inviteCode" }));
    });

    it("로그인 ID가 겹치면 409 `USER_LOGIN_ID_TAKEN`이고, 코드는 쓰이지 않아 다른 ID로 가입할 수 있다", async () => {
      const recipientId = await makeRecipient();
      const invite = await issue(recipientId);
      const taken = (await makeUser("CARE_WORKER")).loginId;
      const res = await signup(signupBody(invite.code, { loginId: taken }));
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("USER_LOGIN_ID_TAKEN");
      expect(await auditOf(recipientId, "GUARDIAN_LINKED")).toHaveLength(0);
      expect((await signup(signupBody(invite.code))).statusCode).toBe(201);
    });

    it("쓸 수 없는 코드로는 로그인 ID가 있는지 알 수 없다(코드 오류가 먼저)", async () => {
      const taken = (await makeUser("CARE_WORKER")).loginId;
      const res = await signup(signupBody("ABCD-EFGH-JKMN", { loginId: taken }));
      expect(res.json().error.code).toBe("REGISTRATION_CODE_EXPIRED");
    });

    it("같은 코드로 동시에 가입하면 한 명만 되고, 진 쪽은 계정도 남지 않는다", async () => {
      const recipientId = await makeRecipient();
      const invite = await issue(recipientId);
      const bodies = Array.from({ length: 4 }, () => signupBody(invite.code));
      const results = await Promise.all(bodies.map((body) => signup(body)));
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409]);
      for (const res of results.filter((r) => r.statusCode === 409)) {
        expect(res.json().error.code).toBe("REGISTRATION_CODE_USED");
      }
      const counts = await Promise.all(bodies.map((body) => userCount(body.loginId as string)));
      expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
      expect(await db.select().from(guardians).where(eq(guardians.recipientId, recipientId))).toHaveLength(1);
      expect(await auditOf(recipientId, "GUARDIAN_LINKED")).toHaveLength(1);
    });

    it("삭제된 대상자의 코드로는 가입할 수 없다", async () => {
      const recipientId = await makeRecipient();
      const invite = await issue(recipientId);
      await db.update(recipients).set({ deletedAt: new Date() }).where(eq(recipients.id, recipientId));
      const res = await signup(signupBody(invite.code));
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("REGISTRATION_CODE_EXPIRED");
    });
  });

  // ── 연결 해제 ──────────────────────────────────────────────────────────

  describe("연결 해제 `DELETE /guardians/{guardianId}`", () => {
    it("끊으면 연결 확인 함수가 거절하고, 목록과 보호자 홈에서 빠지며, 다른 보호자의 연결은 그대로다", async () => {
      const recipientId = await makeRecipient();
      const target = await linkGuardian(recipientId);
      const other = await linkGuardian(recipientId);
      const actor = { userId: target.userId, role: "GUARDIAN" as const };
      expect(await canAccessRecipient(db, actor, recipientId)).toBe(true);

      expect((await call("DELETE", `/guardians/${target.guardianId}`)).statusCode).toBe(204);

      expect(await canAccessRecipient(db, actor, recipientId)).toBe(false);
      await expect(assertRecipientAccess(db, actor, recipientId)).rejects.toMatchObject({ code: "RECIPIENT_NOT_ASSIGNED" });
      expect((await call("GET", "/recipients", target.token)).json().data).toEqual([]);
      const list = await call("GET", `/recipients/${recipientId}/guardians`);
      expect((list.json().data as { id: string }[]).map((g) => g.id)).toEqual([other.guardianId]);
      expect(await canAccessRecipient(db, { userId: other.userId, role: "GUARDIAN" }, recipientId)).toBe(true);
    });

    it("연결과 해제가 감사 로그에 한 줄씩 남고, 다시 끊으면 204이지만 줄이 늘지 않는다. 없는 연결은 404", async () => {
      const recipientId = await makeRecipient();
      const { userId, guardianId, invite } = await linkGuardian(recipientId);
      expect((await call("DELETE", `/guardians/${guardianId}`)).statusCode).toBe(204);
      expect((await call("DELETE", `/guardians/${guardianId}`)).statusCode).toBe(204);
      expect((await call("DELETE", `/guardians/${randomUUID()}`)).statusCode).toBe(404);

      const linked = await auditOf(recipientId, "GUARDIAN_LINKED");
      expect(linked).toHaveLength(1);
      expect(linked[0]).toMatchObject({
        actorType: "USER",
        actorId: userId,
        targetType: "RECIPIENT",
        result: "SUCCESS",
        detail: { guardianId, guardianUserId: userId, inviteId: invite.inviteId },
      });
      const unlinked = await auditOf(recipientId, "GUARDIAN_UNLINKED");
      expect(unlinked).toHaveLength(1);
      expect(unlinked[0]).toMatchObject({ actorType: "USER", actorId: adminId, result: "SUCCESS", detail: { guardianId, guardianUserId: userId } });
    });
  });

  describe("로그인한 보호자의 추가 연결 `POST /guardians` (#1002)", () => {
    const linkMore = (token: string | null, inviteCode: string, relationship = "손자녀") => call("POST", "/guardians", token, { inviteCode, relationship });
    const usedAtOf = async (inviteId: string) => (await db.select().from(guardianInvites).where(eq(guardianInvites.id, inviteId)))[0]!.usedAt;

    it("유효한 코드면 201이고 연결 1줄·감사 로그 `GUARDIAN_LINKED` 1줄이 생기며, 보호자 홈 목록에 새 대상자가 보인다", async () => {
      const first = await makeRecipient();
      const second = await makeRecipient();
      const guardian = await linkGuardian(first);
      const invite = await issue(second);

      const res = await linkMore(guardian.token, invite.code.toLowerCase());
      expect(res.statusCode).toBe(201);
      const data = GuardianLinkResponse.parse(res.json().data);
      expect(Object.keys(res.json().data).sort()).toEqual(["id", "recipientId"]);
      expect(data.recipientId).toBe(second);

      const rows = await db.select().from(guardians).where(and(eq(guardians.userId, guardian.userId), eq(guardians.recipientId, second)));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: data.id, relationship: "손자녀", unlinkedAt: null });
      const [inviteRow] = await db.select().from(guardianInvites).where(eq(guardianInvites.id, invite.inviteId));
      expect(inviteRow).toMatchObject({ usedByUserId: guardian.userId });
      expect(inviteRow!.usedAt).not.toBeNull();
      const audits = await auditOf(second, "GUARDIAN_LINKED");
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({ actorType: "USER", actorId: guardian.userId, result: "SUCCESS" });
      expect(audits[0]!.detail).toMatchObject({ guardianId: data.id, guardianUserId: guardian.userId, inviteId: invite.inviteId });

      const home = (await call("GET", "/recipients", guardian.token)).json().data as { id: string }[];
      expect(home.map((r) => r.id).sort()).toEqual([first, second].sort());
    });

    it("쓴 코드는 409 `REGISTRATION_CODE_USED`, 만료·취소·없는 코드는 409 `REGISTRATION_CODE_EXPIRED`이고 연결이 생기지 않는다", async () => {
      const recipientId = await makeRecipient();
      const guardian = await linkGuardian(await makeRecipient());
      const used = await linkGuardian(recipientId);
      const expired = await issue(recipientId);
      await db.update(guardianInvites).set({ expiresAt: sql`now()` }).where(eq(guardianInvites.id, expired.inviteId));
      const cancelled = await issue(recipientId);
      expect((await call("DELETE", `/guardian-invites/${cancelled.inviteId}`)).statusCode).toBe(204);
      for (const [code, expected] of [
        [used.invite.code, "REGISTRATION_CODE_USED"],
        [expired.code, "REGISTRATION_CODE_EXPIRED"],
        [cancelled.code, "REGISTRATION_CODE_EXPIRED"],
        ["ABCD-EFGH-JKMN", "REGISTRATION_CODE_EXPIRED"],
      ] as const) {
        const res = await linkMore(guardian.token, code);
        expect(res.statusCode, code).toBe(409);
        expect(res.json().error).toMatchObject({ code: expected });
        expect(res.body).not.toContain(code);
      }
      expect(await db.select().from(guardians).where(and(eq(guardians.userId, guardian.userId), eq(guardians.recipientId, recipientId)))).toEqual([]);
    });

    it("이미 연결 중인 대상자의 코드는 409 `GUARDIAN_ALREADY_LINKED`이고 코드가 쓰이지 않아 다른 보호자가 쓸 수 있다", async () => {
      const recipientId = await makeRecipient();
      const guardian = await linkGuardian(recipientId);
      const invite = await issue(recipientId);

      const res = await linkMore(guardian.token, invite.code);
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toMatchObject({ code: "GUARDIAN_ALREADY_LINKED", message: "이미 연결된 어르신입니다." });
      expect(await usedAtOf(invite.inviteId)).toBeNull();
      expect(await db.select().from(guardians).where(and(eq(guardians.userId, guardian.userId), eq(guardians.recipientId, recipientId)))).toHaveLength(1);
      expect(await auditOf(recipientId, "GUARDIAN_LINKED")).toHaveLength(1);

      const other = await linkGuardian(await makeRecipient());
      expect((await linkMore(other.token, invite.code)).statusCode).toBe(201);
    });

    it("끊긴 대상자는 새 코드로 다시 연결할 수 있다", async () => {
      const recipientId = await makeRecipient();
      const guardian = await linkGuardian(recipientId);
      expect((await call("DELETE", `/guardians/${guardian.guardianId}`)).statusCode).toBe(204);
      const invite = await issue(recipientId);
      expect((await linkMore(guardian.token, invite.code)).statusCode).toBe(201);
      expect(await canAccessRecipient(db, { userId: guardian.userId, role: "GUARDIAN" }, recipientId)).toBe(true);
    });

    it("두 코드로 같은 대상자를 동시에 연결해도 연결은 하나이고, 진 쪽의 코드는 쓰이지 않는다", async () => {
      const recipientId = await makeRecipient();
      const guardian = await linkGuardian(await makeRecipient());
      const a = await issue(recipientId);
      const b = await issue(recipientId);
      const results = await Promise.all([linkMore(guardian.token, a.code), linkMore(guardian.token, b.code)]);
      expect(results.map((r) => r.statusCode).sort()).toEqual([201, 409]);
      expect(results.find((r) => r.statusCode === 409)!.json().error.code).toBe("GUARDIAN_ALREADY_LINKED");
      expect(await db.select().from(guardians).where(and(eq(guardians.userId, guardian.userId), eq(guardians.recipientId, recipientId)))).toHaveLength(1);
      expect([await usedAtOf(a.inviteId), await usedAtOf(b.inviteId)].filter((at) => at === null)).toHaveLength(1);
    });

    it("보호자가 아닌 역할은 403 `AUTH_ROLE_FORBIDDEN`, 토큰이 없으면 401이고 코드는 쓰이지 않는다. 모양이 다르면 400", async () => {
      const recipientId = await makeRecipient();
      const invite = await issue(recipientId);
      for (const role of ["ADMIN", "SOCIAL_WORKER", "CARE_WORKER"] as const) {
        const user = await makeUser(role);
        const res = await linkMore(tokenOf(user.id, role), invite.code);
        expect(res.statusCode, role).toBe(403);
        expect(res.json().error).toMatchObject({ code: "AUTH_ROLE_FORBIDDEN" });
      }
      const anonymous = await linkMore(null, invite.code);
      expect(anonymous.statusCode).toBe(401);
      expect(anonymous.json().error).toMatchObject({ code: "AUTH_TOKEN_INVALID" });
      expect(await usedAtOf(invite.inviteId)).toBeNull();

      const guardian = await linkGuardian(await makeRecipient());
      for (const body of [{ inviteCode: "ABCD-EFGH", relationship: "자녀" }, { inviteCode: invite.code, relationship: " " }, { relationship: "자녀" }]) {
        const res = await call("POST", "/guardians", guardian.token, body);
        expect(res.statusCode).toBe(400);
        expect(res.json().error).toMatchObject({ code: "VALIDATION_FAILED" });
      }
      expect(await usedAtOf(invite.inviteId)).toBeNull();
    });

    it("로그와 감사 로그에 초대 코드(원문·해시)·이름이 남지 않는다", async () => {
      const recipientId = await makeRecipient();
      const guardian = await linkGuardian(await makeRecipient());
      const invite = await issue(recipientId);
      const [row] = await db.select().from(guardianInvites).where(eq(guardianInvites.id, invite.inviteId));
      logLines.length = 0;
      expect((await linkMore(guardian.token, invite.code)).statusCode).toBe(201);
      expect((await linkMore(guardian.token, invite.code)).statusCode).toBe(409);

      const everything = `${logLines.join("\n")}\n${JSON.stringify(await auditOf(recipientId, "GUARDIAN_LINKED"))}`;
      expect(everything).toContain(invite.inviteId);
      for (const secret of [invite.code, invite.code.replaceAll("-", ""), row!.codeHash, NAME, "가상대상자"]) {
        expect(everything).not.toContain(secret);
      }
    });
  });

  it("로그와 감사 로그에 초대 코드(원문·해시)·이름·전화번호·비밀번호·로그인 ID가 남지 않는다", async () => {
    const recipientId = await makeRecipient();
    const invite = await issue(recipientId);
    const body = signupBody(invite.code);
    expect((await signup(signupBody(invite.code, { relationship: "" }))).statusCode).toBe(400);
    expect((await signup(body)).statusCode).toBe(201);
    expect((await signup(body)).statusCode).toBe(409);
    const [row] = await db.select().from(guardianInvites).where(eq(guardianInvites.id, invite.inviteId));
    const [link] = await db.select().from(guardians).where(eq(guardians.recipientId, recipientId));
    expect((await call("DELETE", `/guardians/${link!.id}`)).statusCode).toBe(204);

    const everything = `${logLines.join("\n")}\n${JSON.stringify(await db.select().from(auditLogs))}`;
    expect(everything).toContain(invite.inviteId);
    for (const secret of [invite.code, invite.code.replaceAll("-", ""), row!.codeHash, NAME, PHONE, PASSWORD, body.loginId as string]) {
      expect(everything).not.toContain(secret);
    }
  });
});

// "수신 가능"과 온라인 기기 수를 실제 PostgreSQL로 확인합니다(#90). `TEST_DB_URL`이 없으면 건너뜁니다.
// 푸시 토큰·기기·heartbeat·갱신 토큰은 #97·#94 없이 표에 행을 직접 넣어 만듭니다.
import { randomBytes, randomUUID } from "node:crypto";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateUp } from "../db/migrate.js";
import * as schema from "../db/schema/index.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { countOnlineDevices, loadAssignmentFacts } from "./activation.js";
import { isUserAlertReachable, loadAlertReachability } from "./alert-reachability.js";

describe.skipIf(!TEST_DB_URL)("수신 가능·온라인 기기 (DB)", () => {
  let tmp: TempDatabase;
  let db: NodePgDatabase<typeof schema>;
  let agencyId: string;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool);
    db = drizzle(tmp.pool, { schema });
    const [agency] = await db
      .insert(schema.agencies)
      .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
      .returning();
    agencyId = agency!.id;
  });
  afterAll(async () => {
    await tmp?.drop();
  });

  async function user(role: "CARE_WORKER" | "SOCIAL_WORKER" = "CARE_WORKER") {
    const [row] = await db
      .insert(schema.users)
      .values({
        loginId: `u-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: "가상담당자",
        phoneEnc: "enc:test",
        role,
        status: "ACTIVE",
        agencyId,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    return row!;
  }

  const session = (userId: string, overrides: Partial<typeof schema.refreshTokens.$inferInsert> = {}) =>
    db.insert(schema.refreshTokens).values({ userId, tokenHash: randomBytes(16).toString("hex"), expiresAt: new Date(Date.now() + 86_400_000), ...overrides });
  const pushToken = (userId: string, flags = { isNotificationEnabled: true, isEmergencyChannelEnabled: true }) =>
    db.insert(schema.pushTokens).values({ userId, fcmToken: randomBytes(16).toString("hex"), platform: "ANDROID", ...flags });

  const ago = (seconds: number): Date => new Date(Date.now() - seconds * 1000);

describe("loadAlertReachability", () => {
    it("살아 있는 로그인과 켜진 푸시 토큰이 있으면 수신 가능이다", async () => {
      const u = await user();
      await session(u.id);
      await pushToken(u.id);
      expect(await isUserAlertReachable(db, u.id)).toBe(true);
    });

    it("푸시 토큰이 없으면 수신 불가다", async () => {
      const u = await user();
      await session(u.id);
      expect(await isUserAlertReachable(db, u.id)).toBe(false);
    });

    it("갱신 토큰이 폐기됐거나 만료됐으면 수신 불가다", async () => {
      const revoked = await user();
      await session(revoked.id, { revokedAt: new Date() });
      await pushToken(revoked.id);
      const expired = await user();
      await session(expired.id, { expiresAt: ago(1) });
      await pushToken(expired.id);
      const map = await loadAlertReachability(db, [revoked.id, expired.id]);
      expect(map.get(revoked.id)).toBe(false);
      expect(map.get(expired.id)).toBe(false);
    });

    it("알림 권한이나 긴급 채널이 꺼져 있으면 수신 불가다", async () => {
      const noPermission = await user();
      await session(noPermission.id);
      await pushToken(noPermission.id, { isNotificationEnabled: false, isEmergencyChannelEnabled: true });
      const noChannel = await user();
      await session(noChannel.id);
      await pushToken(noChannel.id, { isNotificationEnabled: true, isEmergencyChannelEnabled: false });
      const map = await loadAlertReachability(db, [noPermission.id, noChannel.id]);
      expect(map.get(noPermission.id)).toBe(false);
      expect(map.get(noChannel.id)).toBe(false);
    });

    it("여러 사람을 한 번에 묻고, 모르는 ID와 빈 목록도 다룬다", async () => {
      const a = await user();
      await session(a.id);
      await pushToken(a.id);
      const b = await user();
      const unknown = randomUUID();
      const map = await loadAlertReachability(db, [a.id, b.id, unknown, a.id]);
      expect(map.get(a.id)).toBe(true);
      expect(map.get(b.id)).toBe(false);
      expect(map.get(unknown)).toBe(false);
      expect(map.size).toBe(3);
      expect((await loadAlertReachability(db, [])).size).toBe(0);
    });
  });

  describe("countOnlineDevices", () => {
    async function recipient() {
      const [row] = await db
        .insert(schema.recipients)
        .values({
          recipientCode: `R-${randomUUID()}`,
          name: "가상대상자",
          birthDate: "1940-01-01",
          gender: "F",
          addressRegion: "가상시 가상구 가상동",
          addressDetailEnc: "enc:test",
          agencyId,
          careGroup: "GENERAL",
          benefitType: "BASIC",
          isSpecializedSupport: false,
          serviceStartDate: "2026-12-01",
          emergencyContactsEnc: "enc:test",
          sleepStart: "22:00",
          sleepEnd: "06:00",
          isGuardianAlertEnabled: false,
          status: "PREPARING",
        })
        .returning();
      return row!;
    }
    const device = (recipientId: string, overrides: Partial<typeof schema.devices.$inferInsert> = {}) =>
      db.insert(schema.devices).values({ recipientId, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId: randomUUID(), appVersion: "0.1.0", ...overrides });

    it("기준 시간 안에 heartbeat가 온 ACTIVE 기기만 센다", async () => {
      const r = await recipient();
      await device(r.id, { lastHeartbeatAt: ago(10) });
      await device(r.id, { lastHeartbeatAt: ago(60) });
      await device(r.id, { lastHeartbeatAt: ago(600) }); // 끊김
      await device(r.id); // 첫 heartbeat 전
      await device(r.id, { status: "REVOKED", revokedAt: new Date(), lastHeartbeatAt: new Date() }); // 폐기됨
      expect(await countOnlineDevices(db, r.id, 180)).toBe(2);
    });

    it("기준 시간을 바꾸면 세는 수가 바뀐다", async () => {
      const r = await recipient();
      await device(r.id, { lastHeartbeatAt: ago(100) });
      expect(await countOnlineDevices(db, r.id, 60)).toBe(0);
      expect(await countOnlineDevices(db, r.id, 180)).toBe(1);
    });

    it("다른 대상자의 기기는 세지 않는다", async () => {
      const a = await recipient();
      const b = await recipient();
      await device(a.id, { lastHeartbeatAt: new Date() });
      expect(await countOnlineDevices(db, b.id, 180)).toBe(0);
    });
  });

  describe("loadAssignmentFacts", () => {
    it("배정 행에 담당자 역할과 수신 가능 여부를 붙인다", async () => {
      const [r] = await db
        .insert(schema.recipients)
        .values({
          recipientCode: `R-${randomUUID()}`,
          name: "가상대상자",
          birthDate: "1940-01-01",
          gender: "F",
          addressRegion: "가상시 가상구 가상동",
          addressDetailEnc: "enc:test",
          agencyId,
          careGroup: "GENERAL",
          benefitType: "BASIC",
          isSpecializedSupport: false,
          serviceStartDate: "2026-12-01",
          emergencyContactsEnc: "enc:test",
          sleepStart: "22:00",
          sleepEnd: "06:00",
          isGuardianAlertEnabled: false,
          status: "PREPARING",
        })
        .returning();
      const primary = await user("CARE_WORKER");
      const social = await user("SOCIAL_WORKER");
      await session(primary.id);
      await pushToken(primary.id);
      await db.insert(schema.recipientAssignments).values([
        { recipientId: r!.id, userId: primary.id, alertPriority: 1 },
        { recipientId: r!.id, userId: social.id, alertPriority: 2 },
      ]);
      const facts = await loadAssignmentFacts(db, r!.id);
      expect(facts).toHaveLength(2);
      expect(facts.find((row) => row.userId === primary.id)).toMatchObject({ role: "CARE_WORKER", alertPriority: 1, isReachable: true });
      expect(facts.find((row) => row.userId === social.id)).toMatchObject({ role: "SOCIAL_WORKER", alertPriority: 2, isReachable: false });
    });
  });
});

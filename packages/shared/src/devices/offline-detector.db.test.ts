import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { devices, notifications, recipientAssignments, recipientDevices, recipients, users } from "../db/schema/index.js";
import { createStartupGrace } from "../startup-grace.js";
import type { OpsAlertInput } from "../ops-alert/index.js";
import { createLogger } from "../logger.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createRecipient, createUser } from "../queue/test-fixtures.js";
import type { RecipientPhoneDirectory } from "../recipients/recipient-phones.js";
import { OFFLINE_NOTICE_STAGES, runOfflineCheck } from "./offline-detector.js";

// 이슈 #99 완료 조건(끊김 감지·단계별 알림·켜진 직후 유예)을 실제 PostgreSQL로 확인합니다. 방법은 packages/shared/db/README.md.
// 시간은 DB 시각 기준이라, 시험은 기기 행의 시각을 과거로 옮겨 "그만큼 지난 것"으로 만듭니다.
// 운영 알림(Discord)은 부른 입력만 모으는 가짜입니다.

const device = config.device;

describe.skipIf(!TEST_DB_URL)("기기 끊김 감지와 단계별 알림 (#99)", () => {
  let env: QueueTestEnv;
  const opsAlerts: OpsAlertInput[] = [];
  const logger = createLogger({ service: "test", write: () => undefined });
  const sendOpsAlert = async (input: OpsAlertInput) => {
    opsAlerts.push(input);
    return { status: "SENT", attempts: 1 } as const;
  };

  beforeAll(async () => {
    env = await setupQueueTestEnv();
  });
  afterAll(async () => {
    await env?.close();
  });
  beforeEach(() => {
    opsAlerts.length = 0;
  });

  const check = (extra: { isWithinGrace?: () => boolean; recipientPhones?: RecipientPhoneDirectory } = {}) =>
    runOfflineCheck({ db: env.db, outbox: env.outbox, config, sendOpsAlert, logger, ...extra });

  interface World {
    recipientId: string;
    first: string;
    second: string;
    deviceId: string;
  }

  async function world(options: { recipientStatus?: "ACTIVE" | "INACTIVE"; hasSecond?: boolean } = {}): Promise<World> {
    const { agency, user: first } = await createUser(env.db);
    const [second] = await env.db
      .insert(users)
      .values({
        loginId: `user-${randomUUID()}`,
        passwordHash: "argon2id$test",
        name: "테스트 2차",
        phoneEnc: "test-only",
        role: "CARE_WORKER",
        status: "ACTIVE",
        agencyId: agency.id,
        termsVersion: "v1",
        termsAgreedAt: new Date(),
      })
      .returning();
    const recipient = await createRecipient(env.db, agency.id);
    if (options.recipientStatus && options.recipientStatus !== "ACTIVE") {
      await env.db.update(recipients).set({ status: options.recipientStatus }).where(eq(recipients.id, recipient.id));
    }
    await env.db.insert(recipientAssignments).values([
      { recipientId: recipient.id, userId: first.id, alertPriority: 1 },
      ...(options.hasSecond === false ? [] : [{ recipientId: recipient.id, userId: second!.id, alertPriority: 2 }]),
    ]);
    const [row] = await env.db
      .insert(devices)
      .values({ recipientId: recipient.id, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId: randomUUID(), appVersion: "1.0.0" })
      .returning();
    return { recipientId: recipient.id, first: first.id, second: second!.id, deviceId: row!.id };
  }

  /** 마지막 heartbeat를 `sec`초 전으로 만듭니다(DB 시각 기준). */
  async function heartbeatAgo(deviceId: string, sec: number): Promise<void> {
    await env.tmp.pool.query("UPDATE devices SET last_heartbeat_at = now() - ($2::double precision * interval '1 second') WHERE id = $1", [deviceId, sec]);
  }
  /** 끊김 시작과 마지막 알림을 `sec`초 전으로 옮깁니다. */
  async function ageOffline(deviceId: string, offlineSec: number, noticeSec?: number): Promise<void> {
    await env.tmp.pool.query(
      `UPDATE devices SET offline_since = now() - ($2::double precision * interval '1 second'),
         offline_notified_at = CASE WHEN $3::double precision IS NULL THEN offline_notified_at ELSE now() - ($3::double precision * interval '1 second') END
       WHERE id = $1`,
      [deviceId, offlineSec, noticeSec ?? null],
    );
  }
  const deviceRow = async (id: string) => (await env.db.select().from(devices).where(eq(devices.id, id)))[0]!;
  const offlineNotices = (userId: string) =>
    env.db.select().from(notifications).where(and(eq(notifications.userId, userId), eq(notifications.type, "DEVICE_OFFLINE")));

  describe("끊김 판정", () => {
    it("기준 시간 동안 heartbeat가 없으면 끊김으로 적고 1차 담당자에게만 알림이 한 번 간다", async () => {
      const w = await world();
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 5);

      const result = await check();

      expect(result).toMatchObject({ markedOffline: 1, noticesSent: 1 });
      const row = await deviceRow(w.deviceId);
      expect(row.offlineSince).not.toBeNull();
      expect(row.offlineNoticeStage).toBe(OFFLINE_NOTICE_STAGES.OFFLINE);
      expect(await offlineNotices(w.first)).toHaveLength(1);
      expect(await offlineNotices(w.second)).toHaveLength(0);
      expect(opsAlerts).toEqual([]);
    });

    it("끊김 시작 시각은 마지막 신호 시각이다 (꺼진 시각을 알 수 없을 때)", async () => {
      const w = await world();
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 60);
      const before = await deviceRow(w.deviceId);
      await check();
      const row = await deviceRow(w.deviceId);
      expect(row.offlineSince?.getTime()).toBe(before.lastHeartbeatAt?.getTime());
    });

    it("기준 시간이 되기 전에는 끊김이 아니고 알림도 없다", async () => {
      const w = await world();
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec - 30);
      expect(await check()).toMatchObject({ markedOffline: 0, noticesSent: 0 });
      expect((await deviceRow(w.deviceId)).offlineSince).toBeNull();
      expect(await offlineNotices(w.first)).toHaveLength(0);
    });

    it("점검을 다시 돌려도 같은 단계의 알림이 다시 가지 않는다", async () => {
      const w = await world();
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 5);
      await check();
      await check();
      await check();
      expect(await offlineNotices(w.first)).toHaveLength(1);
    });

    it("점검이 동시에 여러 곳에서 돌아도 알림은 한 번이다", async () => {
      const w = await world();
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 5);
      const other = env.another();
      try {
        await Promise.all([check(), runOfflineCheck({ db: env.db, outbox: other.outbox, config, sendOpsAlert, logger }), check()]);
      } finally {
        await other.close();
      }
      expect(await offlineNotices(w.first)).toHaveLength(1);
      expect((await deviceRow(w.deviceId)).offlineNoticeStage).toBe(OFFLINE_NOTICE_STAGES.OFFLINE);
    });

    it("첫 heartbeat 전의 기기는 알리지 않는다", async () => {
      const w = await world();
      expect(await check()).toMatchObject({ markedOffline: 0, noticesSent: 0 });
      expect(await offlineNotices(w.first)).toHaveLength(0);
    });

    it("활성이 아닌 대상자의 기기는 알리지 않는다", async () => {
      const w = await world({ recipientStatus: "INACTIVE" });
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 5);
      expect(await check()).toMatchObject({ markedOffline: 0, noticesSent: 0 });
      expect(await offlineNotices(w.first)).toHaveLength(0);
    });

    it("1차 담당자가 없으면 알림을 만들지 않지만 끊김은 적는다", async () => {
      const w = await world();
      await env.db.delete(recipientAssignments).where(eq(recipientAssignments.recipientId, w.recipientId));
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 5);
      expect(await check()).toMatchObject({ markedOffline: 1 });
      expect((await deviceRow(w.deviceId)).offlineSince).not.toBeNull();
      expect(await offlineNotices(w.first)).toHaveLength(0);
    });
  });

  describe("카메라 실패", () => {
    it("heartbeat가 오고 있어도 카메라 실패가 실려 오면 끊김과 같게 1차 담당자에게 알린다", async () => {
      const w = await world();
      await env.tmp.pool.query(
        "UPDATE devices SET last_heartbeat_at = now(), warnings = jsonb_build_object('CAMERA_FAILED', (now() - interval '1 minute')::text) WHERE id = $1",
        [w.deviceId],
      );
      expect(await check()).toMatchObject({ markedOffline: 1, noticesSent: 1 });
      expect(await offlineNotices(w.first)).toHaveLength(1);
      const row = await deviceRow(w.deviceId);
      expect(row.offlineSince).not.toBeNull();
    });
  });

  describe("30분 넘게 이어질 때", () => {
    it("1·2차 담당자에게 다시 알리고 관리자에게는 Discord로 기기 번호만 알린다", async () => {
      const w = await world();
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 5);
      await check();
      await ageOffline(w.deviceId, device.offline_escalate_min * 60 + 10);

      expect(await check()).toMatchObject({ noticesSent: 1 });

      expect(await offlineNotices(w.first)).toHaveLength(2);
      expect(await offlineNotices(w.second)).toHaveLength(1);
      expect((await deviceRow(w.deviceId)).offlineNoticeStage).toBe(OFFLINE_NOTICE_STAGES.ESCALATED);
      expect(opsAlerts).toHaveLength(1);
      expect(opsAlerts[0]).toMatchObject({ kind: "DEVICE_OFFLINE_30MIN", subjectId: w.deviceId });
      // 기기 번호 말고 사람을 알아볼 값이 없다
      expect(JSON.stringify(opsAlerts)).not.toContain("테스트");
    });

    it("대상자 폰이 있으면 30분 단계에서 카메라 꺼짐 안내가 대상자 폰에 일반 채널로 한 번 간다 (#170)", async () => {
      const w = await world();
      const [phone] = await env.db.insert(recipientDevices).values({ recipientId: w.recipientId, tokenId: randomUUID(), appVersion: "1.0.0" }).returning();
      const phoneId = phone!.id;
      const recipientPhones: RecipientPhoneDirectory = { listActivePhones: async (_db, recipientId) => (recipientId === w.recipientId ? [phoneId] : []) };
      const phoneNotices = () => env.db.select().from(notifications).where(eq(notifications.recipientDeviceId, phoneId));
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 5);
      await check({ recipientPhones });
      expect(await phoneNotices()).toHaveLength(0);
      await ageOffline(w.deviceId, device.offline_escalate_min * 60 + 10);
      await check({ recipientPhones });
      const rows = await phoneNotices();
      expect(rows.map((n) => [n.type, n.channel, n.userId, n.recipientId])).toEqual([["DEVICE_OFFLINE", "GENERAL", null, w.recipientId]]);
      await check({ recipientPhones });
      expect(await phoneNotices()).toHaveLength(1);
    });

    it("30분이 되기 전에는 다시 알리지 않는다", async () => {
      const w = await world();
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 5);
      await check();
      await ageOffline(w.deviceId, device.offline_escalate_min * 60 - 60);
      expect(await check()).toMatchObject({ noticesSent: 0 });
      expect(await offlineNotices(w.second)).toHaveLength(0);
      expect(opsAlerts).toEqual([]);
    });

    it("그 뒤에는 하루에 한 번만 알린다 (반복 시간 전에는 알리지 않는다)", async () => {
      const w = await world();
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 5);
      await check();
      await ageOffline(w.deviceId, device.offline_escalate_min * 60 + 10);
      await check();
      expect(opsAlerts).toHaveLength(1);

      // 반복 시간이 되기 직전: 다시 알리지 않는다
      await ageOffline(w.deviceId, 25 * 3600, device.offline_repeat_hour * 3600 - 60);
      expect(await check()).toMatchObject({ noticesSent: 0 });
      expect(opsAlerts).toHaveLength(1);

      // 반복 시간이 지남: 1·2차와 Discord에 한 번 더
      await ageOffline(w.deviceId, 25 * 3600, device.offline_repeat_hour * 3600 + 60);
      expect(await check()).toMatchObject({ noticesSent: 1 });
      expect((await deviceRow(w.deviceId)).offlineNoticeStage).toBe(OFFLINE_NOTICE_STAGES.DAILY);
      expect(await offlineNotices(w.first)).toHaveLength(3);
      expect(await offlineNotices(w.second)).toHaveLength(2);
      expect(opsAlerts).toHaveLength(2);

      // 방금 알렸으니 점검을 다시 돌려도 더 가지 않는다
      expect(await check()).toMatchObject({ noticesSent: 0 });
      expect(opsAlerts).toHaveLength(2);
    });

    it("서버가 꺼져 있던 동안 끊긴 기기도 알림 단계는 처음(1차)부터 밟는다", async () => {
      const w = await world();
      // 끊긴 지 이미 하루가 넘은 기기가 서버가 켜진 뒤 처음 잡힌다
      await heartbeatAgo(w.deviceId, 26 * 3600);

      await check();
      expect(await offlineNotices(w.first)).toHaveLength(1);
      expect(await offlineNotices(w.second)).toHaveLength(0);
      expect((await deviceRow(w.deviceId)).offlineNoticeStage).toBe(OFFLINE_NOTICE_STAGES.OFFLINE);

      // 경과 시간에는 서버가 꺼져 있던 시간도 들어가므로 다음 점검에서 30분 단계로 넘어간다 (한 점검에 한 단계)
      await check();
      expect((await deviceRow(w.deviceId)).offlineNoticeStage).toBe(OFFLINE_NOTICE_STAGES.ESCALATED);
      expect(await offlineNotices(w.second)).toHaveLength(1);
    });
  });

  describe("서버를 켠 직후", () => {
    it("유예 시간 동안은 모든 기기가 한꺼번에 끊김으로 알림되지 않는다", async () => {
      const worlds = await Promise.all([world(), world(), world()]);
      for (const w of worlds) {
        await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 60);
      }

      const grace = createStartupGrace();
      const result = await check({ isWithinGrace: () => grace.isWithinGrace(device.offline_threshold_sec) });

      expect(result).toEqual({ isSkipped: true, markedOffline: 0, noticesSent: 0 });
      for (const w of worlds) {
        expect(await offlineNotices(w.first)).toHaveLength(0);
        expect((await deviceRow(w.deviceId)).offlineSince).toBeNull();
      }
    });

    it("유예가 지나면 점검이 돈다", async () => {
      const w = await world();
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 60);
      let now = 0;
      const grace = createStartupGrace(() => now);
      now = device.offline_threshold_sec * 1000 + 1;
      expect(await check({ isWithinGrace: () => grace.isWithinGrace(device.offline_threshold_sec) })).toMatchObject({ isSkipped: false });
      expect((await deviceRow(w.deviceId)).offlineSince).not.toBeNull();
      expect(await offlineNotices(w.first)).toHaveLength(1);
    });
  });

  describe("사건이 진행 중일 때", () => {
    it("체인이 진행 중인 대상자의 끊김 알림은 미루고(상태를 볼 수 없음이 다룸), 사건이 끝나면 보낸다", async () => {
      const w = await world();
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 5);
      const incident = await createIncident(env.db, w.recipientId, "NOTIFYING_1ST");

      expect(await check()).toMatchObject({ noticesSent: 0 });
      expect(await offlineNotices(w.first)).toHaveLength(0);
      expect((await deviceRow(w.deviceId)).offlineNoticeStage).toBeNull();

      await env.tmp.pool.query("UPDATE incidents SET status = 'RESOLVED' WHERE id = $1", [incident.id]);
      expect(await check()).toMatchObject({ noticesSent: 1 });
      expect(await offlineNotices(w.first)).toHaveLength(1);
    });
  });

  describe("다시 연결되면", () => {
    it("heartbeat로 끊김이 풀린 기기는 점검이 다시 알리지 않는다", async () => {
      const w = await world();
      await heartbeatAgo(w.deviceId, device.offline_threshold_sec + 5);
      await check();
      await env.tmp.pool.query("UPDATE devices SET last_heartbeat_at = now(), offline_since = NULL, offline_notice_stage = NULL, offline_notified_at = NULL WHERE id = $1", [w.deviceId]);
      expect(await check()).toMatchObject({ markedOffline: 0, noticesSent: 0 });
      expect(await offlineNotices(w.first)).toHaveLength(1);
    });
  });
});

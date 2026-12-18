import { randomBytes, randomUUID } from "node:crypto";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createFieldCipher, type FieldCipher } from "../crypto/field-cipher.js";
import {
  deviceHeartbeats,
  devices,
  documents,
  incidentActions,
  incidentClips,
  incidents,
  jobRuns,
  loginChallenges,
  reports,
  serverAliveMarks,
  shadowFallRecords,
  users,
  visitLogs,
} from "../db/schema/index.js";
import { createMemoryDocumentStorage, type DocumentStorage } from "../documents/storage.js";
import { config, setupQueueTestEnv, TEST_DB_URL, type QueueTestEnv } from "../queue/test-env.js";
import { createIncident, createRecipient, createUser } from "../queue/test-fixtures.js";
import { clipExpiresAt } from "./clip-retention.js";
import { ANONYMIZED_LOGIN_ID_PREFIX, ANONYMIZED_USER_NAME, cleanupExpiredData, runRetentionCleanupJob } from "./retention-cleanup.js";

// 이슈 #153 할 일 7: 보존 기간이 지난 heartbeat·인증번호·사건 직전 좌표·PDF 원본을 지우고 탈퇴 사용자를 익명화한다.
// 사건·알림·보고서·감사 로그는 남는다. 시계는 행의 시각을 과거로 넣어 당긴다.

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
const r = config.retention;

describe.skipIf(!TEST_DB_URL)("보존 기간 삭제 (#153)", () => {
  let env: QueueTestEnv;
  let agencyId: string;
  let careWorkerId: string;
  let recipientId: string;
  let deviceId: string;
  let cipher: FieldCipher;
  const silent = (() => {
    const noop = () => undefined;
    const logger = { error: noop, warn: noop, info: noop, debug: noop, child: () => logger };
    return logger;
  })();

  beforeAll(async () => {
    env = await setupQueueTestEnv();
    const created = await createUser(env.db);
    agencyId = created.agency.id;
    careWorkerId = created.user.id;
    recipientId = (await createRecipient(env.db, agencyId)).id;
    const [device] = await env.db
      .insert(devices)
      .values({ recipientId, location: "BEDROOM", label: "안방", status: "ACTIVE", tokenId: randomUUID(), appVersion: "1.0.0" })
      .returning();
    deviceId = device!.id;
    cipher = createFieldCipher({ kind: "local", service: "worker", key: randomBytes(32) });
  });
  afterAll(async () => {
    await env?.close();
  });

  const cleanup = (overrides: { storage?: DocumentStorage | null; cipher?: FieldCipher | null } = {}) =>
    cleanupExpiredData({
      db: env.db,
      storage: overrides.storage === undefined ? createMemoryDocumentStorage() : overrides.storage,
      cipher: overrides.cipher === undefined ? cipher : overrides.cipher,
      config,
      logger: silent,
    });

  it("heartbeat는 받은 지 retention.heartbeat_day일이 지난 것만 지운다", async () => {
    const beat = (receivedAt: Date) => ({
      deviceId,
      receivedAt,
      batteryPct: 80,
      isCharging: true,
      temperatureC: 30,
      actualFps: 15,
      isCameraOk: true,
      isWsConnected: true,
      isTooDark: false,
    });
    const rows = await env.db
      .insert(deviceHeartbeats)
      .values([beat(ago(r.heartbeat_day * DAY_MS + HOUR_MS)), beat(ago(r.heartbeat_day * DAY_MS - HOUR_MS))])
      .returning({ id: deviceHeartbeats.id });

    await cleanup();

    const left = await env.db.select({ id: deviceHeartbeats.id }).from(deviceHeartbeats).where(inArray(deviceHeartbeats.id, rows.map((row) => row.id)));
    expect(left.map((row) => row.id)).toEqual([rows[1]!.id]);
  });

  it("서버 생존 신호는 남긴 지 retention.heartbeat_day일이 지난 것만 지운다 (#766)", async () => {
    await env.db.delete(serverAliveMarks);
    const rows = await env.db
      .insert(serverAliveMarks)
      .values([
        { processId: "api", aliveAt: ago(r.heartbeat_day * DAY_MS + HOUR_MS) },
        { processId: "api", aliveAt: ago(r.heartbeat_day * DAY_MS - HOUR_MS) },
      ])
      .returning({ id: serverAliveMarks.id });

    const result = await cleanup();

    const left = await env.db.select({ id: serverAliveMarks.id }).from(serverAliveMarks);
    expect(left.map((row) => row.id)).toEqual([rows[1]!.id]);
    expect(result.counts.serverAliveMarks).toBe(1);
    expect(result.failedSteps).toEqual([]);
    await env.db.delete(serverAliveMarks);
  });

  it("섀도 낙상 기록 전용 메시지는 받은 지 shadow.record_keep_day일이 지난 것만 지운다 (#612)", async () => {
    const keepDay = config.shadow.record_keep_day;
    const record = (receivedAt: Date) => ({
      eventId: randomUUID(),
      deviceId,
      recipientId,
      exceededAt: receivedAt,
      sentAt: receivedAt,
      receivedAt,
      modelVersion: "3f9c0a1b7d2e",
      score: 0.71,
      configVersion: "2026-12-01.1",
    });
    const rows = await env.db
      .insert(shadowFallRecords)
      .values([record(ago(keepDay * DAY_MS + HOUR_MS)), record(ago(keepDay * DAY_MS - HOUR_MS))])
      .returning({ id: shadowFallRecords.id });

    const result = await cleanup();

    const left = await env.db.select({ id: shadowFallRecords.id }).from(shadowFallRecords).where(inArray(shadowFallRecords.id, rows.map((row) => row.id)));
    expect(left.map((row) => row.id)).toEqual([rows[1]!.id]);
    expect(result.counts.shadowFallRecords).toBeGreaterThanOrEqual(1);
    expect(result.failedSteps).toEqual([]);
  });

  it("섀도 기록 단계가 실패해도 다른 단계는 계속하고 그 단계만 실패로 남는다 (#612)", async () => {
    const beat = { deviceId, receivedAt: ago(r.heartbeat_day * DAY_MS + HOUR_MS), batteryPct: 80, isCharging: true, temperatureC: 30, actualFps: 15, isCameraOk: true, isWsConnected: true, isTooDark: false };
    const [old] = await env.db.insert(deviceHeartbeats).values(beat).returning({ id: deviceHeartbeats.id });
    // 이 단계의 DELETE만 실패하게 표 이름을 잠시 바꿉니다.
    await env.db.execute(sql`ALTER TABLE shadow_fall_records RENAME TO shadow_fall_records_moved`);
    try {
      const result = await cleanup();
      expect(result.failedSteps.map((f) => f.step)).toEqual(["shadowFallRecords"]);
      expect(await env.db.select().from(deviceHeartbeats).where(eq(deviceHeartbeats.id, old!.id))).toEqual([]);
    } finally {
      await env.db.execute(sql`ALTER TABLE shadow_fall_records_moved RENAME TO shadow_fall_records`);
    }
  });

  it("관리자 인증번호는 만료된 지 retention.admin_code_after_expire_hour시간이 지난 것만 지운다", async () => {
    const challenge = (expiresAt: Date) => ({ userId: careWorkerId, codeHash: "hash", expiresAt, sentAt: ago(2 * DAY_MS) });
    const rows = await env.db
      .insert(loginChallenges)
      .values([
        challenge(ago((r.admin_code_after_expire_hour + 1) * HOUR_MS)),
        challenge(ago((r.admin_code_after_expire_hour - 1) * HOUR_MS)),
        challenge(new Date(Date.now() + HOUR_MS)),
      ])
      .returning({ id: loginChallenges.id });

    await cleanup();

    const left = await env.db.select({ id: loginChallenges.id }).from(loginChallenges).where(inArray(loginChallenges.id, rows.map((row) => row.id)));
    expect(left.map((row) => row.id).sort()).toEqual([rows[1]!.id, rows[2]!.id].sort());
  });

  describe("사건 직전 10초 좌표 (#639)", () => {
    // 경계 앞뒤 한 시간으로 봅니다. 기한은 `clipExpiresAt`(API `isExpired`와 같은 규칙)입니다.
    const keep = r.clip_after_report_day * DAY_MS;
    const cap = r.clip_max_after_close_day * DAY_MS;
    const justOver = (ms: number) => ago(ms + HOUR_MS);
    const justUnder = (ms: number) => ago(ms - HOUR_MS);

    // 진행 중 사건은 대상자마다 하나뿐이라, 진행 중 사건을 더 만들 때는 다른 대상자(`forRecipient`)를 씁니다.
    async function incidentWithClip(status: "RESOLVED" | "DISMISSED" | "NOTIFYING_1ST", fields: { closedAt?: Date | null; forRecipient?: string } = {}) {
      const incident = await createIncident(env.db, fields.forRecipient ?? recipientId, status);
      await env.db.update(incidents).set({ closedAt: fields.closedAt ?? null }).where(eq(incidents.id, incident.id));
      await env.db.insert(incidentClips).values({ incidentId: incident.id, deviceId, fps: 15, startAt: ago(cap + 10 * DAY_MS), frames: [] });
      return incident.id;
    }
    async function incidentReport(incidentId: string, approvedAt: Date | null) {
      await env.db
        .insert(reports)
        .values({ type: "INCIDENT", recipientId, incidentId, status: approvedAt ? "APPROVED" : "PENDING_REVIEW", approvedAt, isTest: true });
    }
    const clipCount = async (incidentId: string) => (await env.db.select().from(incidentClips).where(eq(incidentClips.incidentId, incidentId))).length;

    it("승인 전 보고서가 있는 사건은 종료 뒤 기간이 지나면 지우고, 지나기 전이면 남긴다", async () => {
      const expired = await incidentWithClip("RESOLVED", { closedAt: justOver(keep) });
      await incidentReport(expired, null);
      const recent = await incidentWithClip("RESOLVED", { closedAt: justUnder(keep) });
      await incidentReport(recent, null);

      await cleanup();

      expect(await clipCount(expired)).toBe(0);
      expect(await clipCount(recent)).toBe(1);
      // 사건과 사건 보고서는 지우지 않는다
      expect(await env.db.select({ id: incidents.id }).from(incidents).where(eq(incidents.id, expired))).toHaveLength(1);
      expect(await env.db.select({ id: reports.id }).from(reports).where(eq(reports.incidentId, expired))).toHaveLength(1);
    });

    it("승인된 사건은 승인 뒤 기간이 지나면 지우되, 승인이 늦어도 종료 뒤 최장 기간을 넘기지 않는다", async () => {
      const approvedLongAgo = await incidentWithClip("RESOLVED", { closedAt: ago(keep + 5 * DAY_MS) });
      await incidentReport(approvedLongAgo, justOver(keep));
      const approvedRecently = await incidentWithClip("RESOLVED", { closedAt: ago(keep + 5 * DAY_MS) });
      await incidentReport(approvedRecently, justUnder(keep));
      // 종료 뒤 최장 기간 경계: 승인은 하루 전이라 승인 기준으로는 남지만 최장 기간에서 걸린다
      const overCap = await incidentWithClip("RESOLVED", { closedAt: justOver(cap) });
      await incidentReport(overCap, ago(DAY_MS));
      const underCap = await incidentWithClip("RESOLVED", { closedAt: justUnder(cap) });
      await incidentReport(underCap, ago(DAY_MS));

      await cleanup();

      expect(await clipCount(approvedLongAgo)).toBe(0);
      expect(await clipCount(approvedRecently)).toBe(1);
      expect(await clipCount(overCap)).toBe(0);
      expect(await clipCount(underCap)).toBe(1);
    });

    it("보고서가 없으면 끝난 시각(없으면 마지막 조치 시각) 기준이고, 진행 중 사건은 남긴다", async () => {
      const closedLongAgo = await incidentWithClip("DISMISSED", { closedAt: justOver(keep) });
      const closedRecently = await incidentWithClip("RESOLVED", { closedAt: justUnder(keep) });
      const noCloseTime = await incidentWithClip("RESOLVED", { closedAt: null });
      await env.db.insert(incidentActions).values({ incidentId: noCloseTime, userId: careWorkerId, actionType: "ON_SITE", clientRequestId: randomUUID(), actedAt: justOver(keep) });
      const open = await incidentWithClip("NOTIFYING_1ST");
      await env.db.insert(incidentActions).values({ incidentId: open, userId: careWorkerId, actionType: "ON_SITE", clientRequestId: randomUUID(), actedAt: justOver(cap) });

      await cleanup();

      expect(await clipCount(closedLongAgo)).toBe(0);
      expect(await clipCount(closedRecently)).toBe(1);
      expect(await clipCount(noCloseTime)).toBe(0);
      expect(await clipCount(open)).toBe(1);
      // 사건 행은 지우지 않는다
      expect(await env.db.select({ id: incidents.id }).from(incidents).where(inArray(incidents.id, [closedLongAgo, noCloseTime]))).toHaveLength(2);
    });

    it("정기 작업이 지우는 사건과 clipExpiresAt(API isExpired의 기준)으로 만료인 사건이 같다", async () => {
      type Case = { status: "RESOLVED" | "NOTIFYING_1ST"; closedAt: Date | null; report: "none" | "pending" | Date };
      const cases: Case[] = [];
      const closings = [justOver(keep), justUnder(keep), justOver(cap), justUnder(cap), ago(DAY_MS)];
      for (const closedAt of closings) {
        cases.push({ status: "RESOLVED", closedAt, report: "none" }, { status: "RESOLVED", closedAt, report: "pending" });
        for (const approvedAt of [justOver(keep), justUnder(keep), ago(DAY_MS)]) {
          if (approvedAt >= closedAt) cases.push({ status: "RESOLVED", closedAt, report: approvedAt });
        }
      }
      cases.push({ status: "NOTIFYING_1ST", closedAt: null, report: "none" });

      const ids: string[] = [];
      for (const c of cases) {
        const forRecipient = c.status === "NOTIFYING_1ST" ? (await createRecipient(env.db, agencyId)).id : recipientId;
        const id = await incidentWithClip(c.status, { closedAt: c.closedAt, forRecipient });
        if (c.report !== "none") await incidentReport(id, c.report === "pending" ? null : c.report);
        ids.push(id);
      }

      await cleanup();

      const now = Date.now();
      for (const [i, c] of cases.entries()) {
        const expiresAt = clipExpiresAt(
          { closedAt: c.status === "RESOLVED" ? c.closedAt : null, reportApprovedAt: c.report instanceof Date ? c.report : null },
          r,
        );
        const expired = expiresAt !== null && expiresAt.getTime() <= now;
        expect(await clipCount(ids[i]!), JSON.stringify(c)).toBe(expired ? 0 : 1);
      }
    });
  });

  describe("업로드 PDF", () => {
    async function uploaded(storage: DocumentStorage, visit: { status: "CONFIRMED" | "DRAFT"; confirmedAt: Date | null } | null) {
      const documentId = randomUUID();
      const storageKey = `documents/${documentId}/original.pdf`;
      const textStorageKey = `documents/${documentId}/text.txt`;
      await storage.put(storageKey, "pdf", "application/pdf");
      await storage.put(textStorageKey, "text", "text/plain");
      await env.db.insert(documents).values({ id: documentId, recipientId, uploadedBy: careWorkerId, storageKey, textStorageKey, fileSize: 3, status: "EXTRACTED" });
      if (visit) {
        await env.db.insert(visitLogs).values({
          recipientId,
          careWorkerId,
          schemaVersion: "0.2-draft",
          status: visit.status,
          source: "PDF",
          documentId,
          visitDate: "2026-11-01",
          confirmedAt: visit.confirmedAt,
        });
      }
      return { documentId, storageKey, textStorageKey };
    }
    const deletedAt = async (documentId: string) => (await env.db.select({ at: documents.originalDeletedAt }).from(documents).where(eq(documents.id, documentId)))[0]?.at ?? null;

    it("기록이 확정된 지 기간이 지난 문서의 원본과 추출 텍스트를 지우고 표시한다. 행은 남는다", async () => {
      const storage = createMemoryDocumentStorage();
      const expired = await uploaded(storage, { status: "CONFIRMED", confirmedAt: ago((r.pdf_after_confirm_day + 1) * DAY_MS) });
      const recent = await uploaded(storage, { status: "CONFIRMED", confirmedAt: ago((r.pdf_after_confirm_day - 1) * DAY_MS) });
      const draft = await uploaded(storage, { status: "DRAFT", confirmedAt: null });
      const noVisit = await uploaded(storage, null);

      const result = await cleanup({ storage });

      expect(storage.keys()).not.toContain(expired.storageKey);
      expect(storage.keys()).not.toContain(expired.textStorageKey);
      expect(await deletedAt(expired.documentId)).toBeInstanceOf(Date);
      for (const kept of [recent, draft, noVisit]) {
        expect(storage.keys()).toContain(kept.storageKey);
        expect(await deletedAt(kept.documentId)).toBeNull();
      }
      expect(result.failedSteps).toEqual([]);
    });

    it("이미 지운 문서는 다음 실행에서 다시 찾지 않는다", async () => {
      const storage = createMemoryDocumentStorage();
      await uploaded(storage, { status: "CONFIRMED", confirmedAt: ago((r.pdf_after_confirm_day + 1) * DAY_MS) });
      await cleanup({ storage });

      const deletes: string[] = [];
      const watching: DocumentStorage = { ...storage, delete: async (key) => void deletes.push(key) };
      const second = await cleanup({ storage: watching });

      expect(second.counts.documents).toBe(0);
      expect(deletes).toEqual([]);
    });

    it("S3 삭제가 실패하면 PDF 단계만 실패로 남고 표시하지 않으며, 다른 단계는 계속한다", async () => {
      const storage = createMemoryDocumentStorage();
      const target = await uploaded(storage, { status: "CONFIRMED", confirmedAt: ago((r.pdf_after_confirm_day + 1) * DAY_MS) });
      const denied: DocumentStorage = {
        ...storage,
        delete: async () => {
          const error = new Error("접근 거부");
          error.name = "AccessDenied";
          throw error;
        },
      };
      const [user] = await env.db.insert(users).values(deletedUserValues()).returning({ id: users.id });

      const result = await cleanup({ storage: denied });

      expect(result.failedSteps).toEqual([{ step: "documents", reason: "AccessDenied" }]);
      expect(await deletedAt(target.documentId)).toBeNull();
      const [after] = await env.db.select({ loginId: users.loginId }).from(users).where(eq(users.id, user!.id));
      expect(after!.loginId).toBe(`${ANONYMIZED_LOGIN_ID_PREFIX}${user!.id}`);
    });
  });

  describe("탈퇴·삭제한 사용자", () => {
    it("이름·전화번호·로그인 ID를 알아볼 수 없게 바꾸고 이메일을 비운다. 삭제되지 않은 사용자는 그대로다", async () => {
      const [gone] = await env.db.insert(users).values(deletedUserValues()).returning({ id: users.id });
      const { user: kept } = await createUser(env.db);

      await cleanup();

      const [after] = await env.db.select().from(users).where(eq(users.id, gone!.id));
      expect(after).toMatchObject({ loginId: `${ANONYMIZED_LOGIN_ID_PREFIX}${gone!.id}`, name: ANONYMIZED_USER_NAME, emailEnc: null });
      expect(await cipher.decrypt("phone", after!.phoneEnc)).toBe("");
      const [untouched] = await env.db.select().from(users).where(eq(users.id, kept.id));
      expect(untouched).toMatchObject({ loginId: kept.loginId, name: kept.name, phoneEnc: kept.phoneEnc });
    });

    it("이미 바꾼 사용자는 다시 바꾸지 않는다", async () => {
      await env.db.insert(users).values(deletedUserValues());
      await cleanup();

      const second = await cleanup();

      expect(second.counts.anonymizedUsers).toBe(0);
    });
  });

  it("저장소·암호화가 없으면 그 단계만 건너뛴다", async () => {
    const result = await cleanup({ storage: null, cipher: null });

    expect(result.skippedSteps).toEqual([
      { step: "documents", reason: "NO_STORAGE" },
      { step: "anonymizedUsers", reason: "NO_CIPHER" },
    ]);
    expect(result.failedSteps).toEqual([]);
  });

  it("정기 작업으로는 같은 날 한 번만 돌고 실행 기록에 단계별 수를 남긴다", async () => {
    const deps = { db: env.db, storage: createMemoryDocumentStorage(), cipher, config, logger: silent, runDate: "2026-12-10" };
    const first = await runRetentionCleanupJob(deps);
    const again = await runRetentionCleanupJob(deps);

    expect(first.status).toBe("done");
    expect(again).toEqual({ status: "skipped" });
    const [run] = await env.db.select().from(jobRuns).where(eq(jobRuns.jobName, "RETENTION_CLEANUP"));
    expect(run!.result).toMatchObject({ counts: expect.any(Object), failedSteps: [] });
  });

  function deletedUserValues() {
    return {
      loginId: `user-${randomUUID()}`,
      passwordHash: "argon2id$test",
      name: "탈퇴 전 이름",
      phoneEnc: "test-only",
      emailEnc: "test-only",
      role: "GUARDIAN" as const,
      status: "ACTIVE" as const,
      termsVersion: "v1",
      termsAgreedAt: new Date(),
      deletedAt: ago(DAY_MS),
    };
  }
});

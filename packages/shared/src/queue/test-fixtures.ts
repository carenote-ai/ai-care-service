import { randomUUID } from "node:crypto";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type pg from "pg";
import * as schema from "../db/schema/index.js";

// DB 시험용 기본 데이터. 민감 컬럼(`_enc`)은 이 시험이 읽지 않아 자리만 채웁니다.

export type TestDb = NodePgDatabase<typeof schema>;
export const testDb = (pool: pg.Pool): TestDb => drizzle(pool, { schema });

export async function createUser(db: TestDb) {
  const [agency] = await db
    .insert(schema.agencies)
    .values({ sido: "서울특별시", sigungu: "종로구", name: "테스트 기관", reportEmail: "agency@example.test", phone: "02-000-0000" })
    .returning();
  const [user] = await db
    .insert(schema.users)
    .values({
      loginId: `user-${randomUUID()}`,
      passwordHash: "argon2id$test",
      name: "테스트 담당자",
      phoneEnc: "test-only",
      role: "CARE_WORKER",
      status: "ACTIVE",
      agencyId: agency!.id,
      termsVersion: "v1",
      termsAgreedAt: new Date(),
    })
    .returning();
  return { agency: agency!, user: user! };
}

export async function createRecipient(db: TestDb, agencyId: string) {
  const [row] = await db
    .insert(schema.recipients)
    .values({
      recipientCode: `R-${randomUUID()}`,
      name: "테스트 대상자",
      birthDate: "1940-01-01",
      gender: "F",
      addressRegion: "서울특별시 종로구 테스트동",
      addressDetailEnc: "test-only",
      phoneEnc: "test-only",
      agencyId,
      careGroup: "GENERAL",
      benefitType: "BASIC",
      isSpecializedSupport: false,
      serviceStartDate: "2026-12-01",
      emergencyContactsEnc: "test-only",
      healthNotesEnc: "test-only",
      sleepStart: "22:00",
      sleepEnd: "06:00",
      isGuardianAlertEnabled: true,
      status: "ACTIVE",
    })
    .returning();
  return row!;
}

export async function createIncident(db: TestDb, recipientId: string, status: (typeof schema.incidents.$inferInsert)["status"]) {
  const [row] = await db
    .insert(schema.incidents)
    .values({
      displayNo: `FALL-20261207-${randomUUID().slice(0, 8)}`,
      recipientId,
      type: "FALL",
      status,
      escalationMode: "CHAIN",
      isTest: true,
      traceId: randomUUID(),
      sourceEventId: randomUUID(),
      detectedAt: new Date(),
      receivedAt: new Date(),
    })
    .returning();
  return row!;
}

export async function createPushToken(db: TestDb, userId: string) {
  await db.insert(schema.pushTokens).values({
    userId,
    fcmToken: `test-token-${randomUUID()}`,
    platform: "android",
    isNotificationEnabled: true,
    isEmergencyChannelEnabled: true,
  });
}

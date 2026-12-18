// DB에서 다시 세는 서비스 지표 (명세 02 F-OPS-02, 이슈 #168 완료 조건 "테스트 사건 지표에 test=\"true\" 라벨").
// `TEST_DB_URL`이 없으면 건너뜁니다. 임시 DB를 만들고 끝나면 지웁니다.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as schema from "../db/schema/index.js";
import { migrateUp } from "../db/migrate.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { createIncident, createRecipient, createUser, testDb, type TestDb } from "../queue/test-fixtures.js";
import { metricsRegistry } from "./catalog.js";
import { collectServiceMetricsFromDb, emergencyCallVia } from "./db-collector.js";

describe("119 계기 → 경로", () => {
  it("발송 실패는 dlq, 담당자가 고른 것은 manual, 나머지는 chain이다", () => {
    expect(emergencyCallVia("PUSH_FAILED")).toBe("dlq");
    expect(emergencyCallVia("MANUAL")).toBe("manual");
    expect(emergencyCallVia("NO_RESPONSE")).toBe("chain");
    expect(emergencyCallVia("UNOBSERVED")).toBe("chain");
    expect(emergencyCallVia("HELP_REQUEST")).toBe("chain");
  });
});

describe.skipIf(!TEST_DB_URL)("DB에서 세는 서비스 지표", () => {
  let tmp: TempDatabase;
  let db: TestDb;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool);
    db = testDb(tmp.pool);
  });
  afterAll(async () => {
    await tmp?.drop();
  });
  beforeEach(() => {
    metricsRegistry.resetValues();
  });

  async function addNotification(input: { incidentId: string | null; userId: string; channel: "EMERGENCY" | "GENERAL"; status: "SENT" | "DELIVERED" | "FAILED"; sentAt?: Date; deliveredAt?: Date }) {
    const [row] = await db
      .insert(schema.notifications)
      .values({ userId: input.userId, type: input.incidentId ? "INCIDENT_STEP" : "REPORT_PENDING", channel: input.channel, incidentId: input.incidentId, step: input.incidentId ? 1 : null, status: input.status, title: "알림", body: "본문" })
      .returning();
    if (input.sentAt) {
      await db.insert(schema.notificationEvents).values({ notificationId: row!.id, status: "SENT", occurredAt: input.sentAt, source: "WORKER" });
    }
    if (input.deliveredAt) {
      await db.insert(schema.notificationEvents).values({ notificationId: row!.id, status: "DELIVERED", occurredAt: input.deliveredAt, source: "APP" });
    }
  }

  it("체인·조치·119·알림·재확인·보류·상한·불일치를 세고 테스트 사건은 test=\"true\"로 나눈다", async () => {
    const { agency, user } = await createUser(db);
    const recipient = await createRecipient(db, agency.id);
    const real = await createIncident(db, recipient.id, "NOTIFYING_2ND");
    const test = await createIncident(db, recipient.id, "RESOLVED");
    const t0 = new Date("2026-12-17T01:00:00Z");
    await db
      .update(schema.incidents)
      .set({ isTest: false, step1NotifiedAt: t0, step2NotifiedAt: t0, verification: "MISMATCH" })
      .where(eq(schema.incidents.id, real.id));
    await db.update(schema.incidents).set({ isTest: true, step1NotifiedAt: t0 }).where(eq(schema.incidents.id, test.id));

    await db.insert(schema.incidentActions).values([
      { incidentId: real.id, userId: user.id, actionType: "ON_SITE", clientRequestId: randomUUID(), actedAt: t0 },
      { incidentId: test.id, userId: user.id, actionType: "FALSE_ALARM", clientRequestId: randomUUID(), actedAt: t0 },
    ]);
    await db.insert(schema.emergencyCalls).values([
      { incidentId: real.id, trigger: "PUSH_FAILED", payloadEnc: "test-only" },
      { incidentId: test.id, trigger: "NO_RESPONSE", payloadEnc: "test-only" },
    ]);
    await db.insert(schema.incidentEvents).values([
      { incidentId: real.id, kind: "RECHECK", detail: { result: "DANGER_PERSISTS" }, occurredAt: t0 },
      { incidentId: test.id, kind: "RECHECK", detail: { result: "RECOVERED" }, occurredAt: t0 },
      { incidentId: real.id, kind: "CALL_HOLD", detail: { reason: "MISMATCH" }, occurredAt: t0 },
      { incidentId: real.id, kind: "CALL_HOLD", detail: { reason: "DISPATCH_NO_REPLY" }, occurredAt: new Date(t0.getTime() + 60_000) },
      { incidentId: real.id, kind: "STEP_CHANGED", detail: { reason: "SYSTEM_CALL_CAP" }, occurredAt: t0 },
      { incidentId: real.id, kind: "STEP_CHANGED", detail: { reason: "SYSTEM_CALL_CAP" }, occurredAt: t0 },
    ]);
    await addNotification({ incidentId: real.id, userId: user.id, channel: "EMERGENCY", status: "DELIVERED", sentAt: t0, deliveredAt: new Date(t0.getTime() + 1500) });
    await addNotification({ incidentId: real.id, userId: user.id, channel: "EMERGENCY", status: "FAILED" });
    await addNotification({ incidentId: test.id, userId: user.id, channel: "EMERGENCY", status: "SENT", sentAt: t0 });
    await addNotification({ incidentId: null, userId: user.id, channel: "GENERAL", status: "DELIVERED", sentAt: t0, deliveredAt: new Date(t0.getTime() + 40_000) });

    metricsRegistry.setCollector("db", () => collectServiceMetricsFromDb(db));
    const text = await metricsRegistry.render();
    metricsRegistry.removeCollector("db");

    const expected = [
      'escalation_step_notified_total{step="1",test="false"} 1',
      'escalation_step_notified_total{step="2",test="false"} 1',
      'escalation_step_notified_total{step="1",test="true"} 1',
      'escalation_step_notified_total{step="2",test="true"} 0',
      'incident_actions_total{action_type="ON_SITE",test="false"} 1',
      'incident_actions_total{action_type="FALSE_ALARM",test="true"} 1',
      'emergency_calls_total{trigger="PUSH_FAILED",via="dlq",test="false"} 1',
      'emergency_calls_total{trigger="NO_RESPONSE",via="chain",test="true"} 1',
      'push_sent_total{channel="EMERGENCY",test="false"} 1',
      'push_sent_total{channel="EMERGENCY",test="true"} 1',
      'push_delivered_total{channel="EMERGENCY",test="false"} 1',
      'push_delivered_total{channel="EMERGENCY",test="true"} 0',
      'push_failed_total{channel="EMERGENCY",test="false"} 1',
      'push_sent_total{channel="GENERAL",test="false"} 1',
      'push_delivered_total{channel="GENERAL",test="false"} 1',
      'push_delivery_latency_seconds_bucket{channel="EMERGENCY",test="false",le="2"} 1',
      'push_delivery_latency_seconds_bucket{channel="EMERGENCY",test="false",le="1"} 0',
      'push_delivery_latency_seconds_sum{channel="EMERGENCY",test="false"} 1.5',
      'push_delivery_latency_seconds_bucket{channel="GENERAL",test="false",le="30"} 0',
      'push_delivery_latency_seconds_bucket{channel="GENERAL",test="false",le="60"} 1',
      'recheck_results_total{result="DANGER_PERSISTS",test="false"} 1',
      'recheck_results_total{result="RECOVERED",test="true"} 1',
      // 한 사건의 두 번째 보류는 세지 않습니다(첫 보류 사유).
      'emergency_call_holds_total{reason="MISMATCH",test="false"} 1',
      'emergency_call_cap_deferred_total{test="false"} 1',
      'incident_mismatch_total{test="false"} 1',
    ];
    for (const line of expected) {
      expect(text).toContain(line);
    }
    expect(text).not.toContain('emergency_call_holds_total{reason="DISPATCH_NO_REPLY"');
    expect(text).not.toContain("metrics_collect_failures_total{");
  });

  it("DB를 읽지 못하면 실패 수만 올리고 직전 값은 지우지 않는다", async () => {
    metricsRegistry.setCollector("db", () => collectServiceMetricsFromDb(db));
    const before = await metricsRegistry.render();
    expect(before).toContain('incident_mismatch_total{test="false"} 1');
    metricsRegistry.setCollector("db", () => collectServiceMetricsFromDb({ execute: () => Promise.reject(new Error("연결 끊김")) } as never));
    const after = await metricsRegistry.render();
    metricsRegistry.removeCollector("db");
    expect(after).toContain('incident_mismatch_total{test="false"} 1');
    expect(after).toContain('metrics_collect_failures_total{collector="db"} 1');
  });
});

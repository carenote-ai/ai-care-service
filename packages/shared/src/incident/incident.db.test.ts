import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditDetailError } from "../audit/pii.js";
import { migrateUp } from "../db/migrate.js";
import { incidentEvents, incidents } from "../db/schema/index.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { createRecipient, createUser, testDb, type TestDb } from "../queue/test-fixtures.js";
import { insertWithDisplayNo } from "./display-no.js";
import { recordIncidentEvent } from "./incident-events.js";
import { lockRecipientIncidents } from "./locks.js";

// 이슈 #100 할 일 6·11번을 실제 PostgreSQL로 확인합니다. 방법은 packages/shared/db/README.md.

describe.skipIf(!TEST_DB_URL)("사건 공통 함수 (DB)", () => {
  let tmp: TempDatabase;
  let db: TestDb;
  let recipientId: string;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool);
    db = testDb(tmp.pool);
    const { agency } = await createUser(db);
    recipientId = (await createRecipient(db, agency.id)).id;
  });
  afterAll(async () => {
    await tmp?.drop();
  });

  function incidentValues(displayNo: string) {
    return {
      displayNo,
      recipientId,
      type: "FALL" as const,
      status: "RESOLVED" as const,
      escalationMode: "CHAIN" as const,
      isTest: true,
      traceId: randomUUID(),
      sourceEventId: randomUUID(),
      detectedAt: new Date(),
      receivedAt: new Date(),
    };
  }

  async function insertIncident(at: Date, type: "FALL" | "LYING_LONG" | "HELP_REQUEST" = "FALL"): Promise<string> {
    return db.transaction(async (tx) =>
      insertWithDisplayNo(tx, type, at, async (displayNo) => {
        const [row] = await tx.insert(incidents).values({ ...incidentValues(displayNo), type }).returning();
        return row!.displayNo;
      }),
    );
  }

  describe("사건 이력 기록 함수 (할 일 11번)", () => {
    it("상태 변경과 같은 트랜잭션에서 부르면 1줄이 남는다", async () => {
      const [incident] = await db.insert(incidents).values(incidentValues(`T-${randomUUID()}`)).returning();
      await db.transaction(async (tx) => {
        await tx.update(incidents).set({ status: "DISMISSED" }).where(eq(incidents.id, incident!.id));
        await recordIncidentEvent(tx, { incidentId: incident!.id, kind: "STEP_CHANGED", detail: { fromStep: 1, toStep: 2 } });
      });
      const rows = await db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incident!.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ kind: "STEP_CHANGED", detail: { fromStep: 1, toStep: 2 } });
      expect(rows[0]!.occurredAt).toBeInstanceOf(Date);
    });

    it("트랜잭션이 실패하면 이력도 남지 않는다", async () => {
      const [incident] = await db.insert(incidents).values(incidentValues(`T-${randomUUID()}`)).returning();
      await expect(
        db.transaction(async (tx) => {
          await recordIncidentEvent(tx, { incidentId: incident!.id, kind: "RECHECK" });
          throw new Error("상태 변경 실패");
        }),
      ).rejects.toThrow("상태 변경 실패");
      expect(await db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incident!.id))).toHaveLength(0);
    });

    it("detail에 개인정보로 보이는 키가 있으면 던지고 남기지 않는다", async () => {
      const [incident] = await db.insert(incidents).values(incidentValues(`T-${randomUUID()}`)).returning();
      await expect(
        db.transaction((tx) => recordIncidentEvent(tx, { incidentId: incident!.id, kind: "RECHECK", detail: { recipientName: "x" } })),
      ).rejects.toBeInstanceOf(AuditDetailError);
      expect(await db.select().from(incidentEvents).where(eq(incidentEvents.incidentId, incident!.id))).toHaveLength(0);
    });
  });

  describe("표시 번호 (할 일 6번)", () => {
    it("날짜별 1부터, 종류를 가리지 않고 이어서 센다", async () => {
      const day = new Date("2031-03-01T03:00:00Z"); // 한국 2031-03-01 12:00
      expect(await insertIncident(day)).toBe("FALL-20310301-0001");
      expect(await insertIncident(day, "LYING_LONG")).toBe("LYING-20310301-0002");
      expect(await insertIncident(day, "HELP_REQUEST")).toBe("HELP-20310301-0003");
      // 한국 시간으로 다음 날이면 다시 1부터
      expect(await insertIncident(new Date("2031-03-01T15:00:00Z"))).toBe("FALL-20310302-0001");
    });

    it("동시에 10건을 만들어도 번호가 겹치지 않고 1~10이다", async () => {
      const day = new Date("2031-04-01T03:00:00Z");
      const made = await Promise.all(Array.from({ length: 10 }, () => insertIncident(day)));
      expect(new Set(made).size).toBe(10);
      expect(made.map((n) => Number(n.split("-")[2])).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    });

    it("잠금 없이 같은 번호를 넣던 트랜잭션이 먼저 커밋하면 유일 제약에 걸린 뒤 다음 번호로 다시 넣는다", async () => {
      const day = new Date("2031-05-01T03:00:00Z");
      // 잠금을 쓰지 않는 다른 연결이 같은 번호를 넣고 아직 커밋하지 않은 상황
      const other = await tmp.pool.connect();
      await other.query("BEGIN");
      const v = incidentValues("FALL-20310501-0001");
      await other.query(
        `INSERT INTO incidents (display_no, recipient_id, type, status, escalation_mode, is_test, trace_id, source_event_id, detected_at, received_at)
         VALUES ($1, $2, 'FALL', 'RESOLVED', 'CHAIN', true, $3, $4, now(), now())`,
        [v.displayNo, recipientId, v.traceId, v.sourceEventId],
      );
      let calls = 0;
      const pending = db.transaction(async (tx) =>
        insertWithDisplayNo(tx, "FALL", day, async (displayNo) => {
          calls += 1;
          const [row] = await tx.insert(incidents).values(incidentValues(displayNo)).returning();
          return row!.displayNo;
        }),
      );
      await new Promise((r) => setTimeout(r, 100)); // 첫 넣기가 유일 색인에서 기다리게 둠
      await other.query("COMMIT");
      other.release();
      expect(await pending).toBe("FALL-20310501-0002");
      expect(calls).toBe(2);
    });
  });

  describe("대상자 잠금", () => {
    it("같은 대상자의 두 트랜잭션은 차례로 돈다", async () => {
      const order: string[] = [];
      const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
      await Promise.all([
        db.transaction(async (tx) => {
          await lockRecipientIncidents(tx, recipientId);
          order.push("A 시작");
          await pause(100);
          order.push("A 끝");
        }),
        (async () => {
          await pause(20);
          await db.transaction(async (tx) => {
            await lockRecipientIncidents(tx, recipientId);
            order.push("B 시작");
          });
        })(),
      ]);
      expect(order).toEqual(["A 시작", "A 끝", "B 시작"]);
    });
  });
});

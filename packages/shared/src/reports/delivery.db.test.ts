import { DailyReportContent, idempotencyKey } from "@ai-care/contracts";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../config/load.js";
import { migrateUp } from "../db/migrate.js";
import { agencies, auditLogs, guardians, notifications, recipients, reportDeliveries, reports, users } from "../db/schema/index.js";
import { createTempDatabase, TEST_DB_URL, type TempDatabase } from "../db/test-db.js";
import { createLogger } from "../logger.js";
import type { OpsAlertInput } from "../ops-alert/catalog.js";
import { processQueueMessage } from "../queue/consumer.js";
import { createEnvelope } from "../queue/envelope.js";
import { createOutbox } from "../queue/outbox.js";
import { createRecipient, createUser, testDb, type TestDb } from "../queue/test-fixtures.js";
import { createReportDeliverHandler, type ReportMail } from "./delivery-handler.js";
import { renderAgencyReportHtml } from "./delivery-render.js";
import { runReportDeliveryJob } from "./delivery-requeue.js";

// 이슈 #143 완료 조건: 승인한 보고서만, 등록된 받는 사람에게만, 메일에 개인정보 없이, 실패하면 `DELIVERY_FAILED`와 운영 알림, 겹쳐 받아도 한 번. 메일·PDF는 가짜입니다.

const logger = createLogger({ service: "test", write: () => undefined });
const config = loadConfig();
const RECIPIENT_NAME = "가상대상자01";
const ADDRESS = "서울특별시 종로구 테스트동";

const content = DailyReportContent.parse({
  header: { who: RECIPIENT_NAME, when: "2026-12-09", where: ["거실"], what: "일일 케어 리포트", how: "카메라 감지", why: "일상 안전 확인" },
  summaryLine: { text: "건강 <양호>", source: "AI" },
  overallStatus: { activity: "NORMAL", health: "GOOD", meal: "CONFIRMED", mealCount: 2, medication: "TAKEN", emotion: "STABLE" },
  activity: { postureMinutes: { standing: 1, sitting: 1, lying: 1, absent: 1 }, byCamera: [], hourly: [], baseline: null },
  visitLogs: [],
  anomalies: [],
  incidents: [],
  recommendations: [],
  guardian: { summaryLine: "건강하게 지내셨습니다.", recommendations: [] },
});

describe.skipIf(!TEST_DB_URL)("REPORT_DELIVER 보고서 전달 (#143)", () => {
  let tmp: TempDatabase;
  let db: TestDb;
  let agencyId: string;

  beforeAll(async () => {
    tmp = await createTempDatabase(TEST_DB_URL as string);
    await migrateUp(tmp.pool);
    db = testDb(tmp.pool);
    agencyId = (await createUser(db)).agency.id;
  });
  afterAll(async () => {
    await tmp?.drop();
  });

  /** 승인할 때 고정되는 기관 주소(`approved_agency_email`)는 지금의 기관 주소로 둡니다. 비운 값(`null`)을 주면 주소가 없었던 승인입니다. */
  async function newReport(options: { guardianCount?: number; status?: "APPROVED" | "PENDING_REVIEW"; isTest?: boolean; approvedAgencyEmail?: string | null } = {}) {
    const [agencyNow] = await db.select({ email: agencies.reportEmail }).from(agencies).where(eq(agencies.id, agencyId));
    const approvedAgencyEmail = options.approvedAgencyEmail === undefined ? agencyNow!.email.trim() || null : options.approvedAgencyEmail;
    const recipient = await createRecipient(db, agencyId);
    await db.update(recipients).set({ name: RECIPIENT_NAME, addressRegion: ADDRESS }).where(eq(recipients.id, recipient.id));
    const guardianIds: string[] = [];
    for (let i = 0; i < (options.guardianCount ?? 1); i += 1) {
      const { user } = await createUser(db);
      await db.update(users).set({ role: "GUARDIAN", status: "ACTIVE", agencyId: null }).where(eq(users.id, user.id));
      await db.insert(guardians).values({ recipientId: recipient.id, userId: user.id, relationship: "자녀", linkedAt: new Date() });
      guardianIds.push(user.id);
    }
    const [report] = await db
      .insert(reports)
      .values({ type: "DAILY", recipientId: recipient.id, reportDate: "2026-12-09", status: options.status ?? "APPROVED", content, isTest: options.isTest ?? false, approvedAt: new Date(), approvedAgencyEmail })
      .returning();
    return { report: report!, guardianIds, recipientId: recipient.id };
  }

  function setup(options: { mailFails?: boolean } = {}) {
    const mails: ReportMail[] = [];
    const htmls: string[] = [];
    const alerts: OpsAlertInput[] = [];
    const objects = new Map<string, Uint8Array>();
    const state = { mailFails: options.mailFails ?? false };
    const outbox = createOutbox({ db, sqs: { send: async () => undefined }, config: config.outbox, logger });
    const handler = createReportDeliverHandler({
      db,
      outbox,
      storage: {
        put: async (key, body) => void objects.set(key, body),
        get: async (key) => objects.get(key)!,
      },
      mailer: {
        send: async (mail) => {
          if (state.mailFails) throw new Error("가짜 메일 실패");
          mails.push(mail);
        },
      },
      pdf: { render: async (html) => (htmls.push(html), new TextEncoder().encode("%PDF-fake")) },
      maxAttempts: 3,
      sendOpsAlert: async (input) => (alerts.push(input), { status: "SENT", attempts: 1 }),
      logger,
    });
    const deliver = async (reportId: string, round = 1, receiveCount = 1) => {
      const message = createEnvelope({
        type: "REPORT_DELIVER",
        idempotencyKey: idempotencyKey.reportDeliver(reportId, round),
        traceId: randomUUID(),
        incidentId: null,
        payload: { reportId },
      });
      return processQueueMessage(
        { db, sqs: { delete: async () => undefined }, queue: "REPORT", handler, logger },
        { body: JSON.stringify(message), receiptHandle: "h", sqsMessageId: "m", receiveCount },
      );
    };
    return { mails, htmls, alerts, objects, state, outbox, deliver };
  }

  const statusOf = async (id: string) => (await db.select().from(reports).where(eq(reports.id, id)))[0]!.status;
  const rowsOf = (id: string) => db.select().from(reportDeliveries).where(eq(reportDeliveries.reportId, id));
  const pushesOf = (id: string) => db.select().from(notifications).where(and(eq(notifications.reportId, id), eq(notifications.type, "REPORT_DELIVERED")));

  it("승인하지 않은 보고서는 아무것도 보내지 않는다", async () => {
    const { report } = await newReport({ status: "PENDING_REVIEW" });
    const t = setup();
    await t.deliver(report.id);
    expect(t.mails).toHaveLength(0);
    expect(await rowsOf(report.id)).toHaveLength(0);
    expect(await pushesOf(report.id)).toHaveLength(0);
  });

  it("등록된 기관 주소와 연결된 보호자에게만 보내고, 메일 제목·본문과 푸시에 대상자 정보가 없다", async () => {
    const { report, guardianIds } = await newReport({ guardianCount: 2, isTest: true });
    const t = setup();
    await t.deliver(report.id);
    const [agency] = await db.select().from(agencies).where(eq(agencies.id, agencyId));
    expect(t.mails.map((mail) => mail.to)).toEqual([agency!.reportEmail]);
    const mail = t.mails[0]!;
    expect(mail.subject.startsWith("[테스트] 일일 케어 리포트 2026-12-09")).toBe(true);
    for (const text of [mail.subject, mail.text, mail.attachment.filename]) {
      expect(text).not.toContain(RECIPIENT_NAME);
      expect(text).not.toContain("종로구");
    }
    // PDF에는 주소가 없고, 첫 줄에 테스트 표시가 있으며, 본문은 이스케이프합니다.
    expect(t.htmls[0]).toContain("<h1>[테스트] 일일 케어 리포트</h1>");
    expect(t.htmls[0]).toContain("건강 &lt;양호&gt;");
    expect(t.htmls[0]).not.toContain(ADDRESS);
    const pushes = await pushesOf(report.id);
    expect(pushes.map((push) => push.userId).sort()).toEqual([...guardianIds].sort());
    for (const push of pushes) expect(`${push.title} ${push.body}`).not.toContain(RECIPIENT_NAME);
    expect(await statusOf(report.id)).toBe("DELIVERED");
    const rows = await rowsOf(report.id);
    expect(rows.every((row) => row.status === "DELIVERED")).toBe(true);
    const logs = await db.select().from(auditLogs).where(and(eq(auditLogs.targetId, report.id), eq(auditLogs.action, "REPORT_DELIVERED")));
    expect(logs).toHaveLength(3);
  });

  it("같은 메시지를 두 번 받아도 한 번만 보낸다", async () => {
    const { report } = await newReport();
    const t = setup();
    await t.deliver(report.id);
    expect(await t.deliver(report.id, 1, 2)).toBe("DUPLICATE");
    expect(t.mails).toHaveLength(1);
    expect(await pushesOf(report.id)).toHaveLength(1);
  });

  it("메일이 실패하면 정한 횟수까지 다시 받고, 끝내 실패하면 DELIVERY_FAILED·사유·운영 알림을 남긴다. 성공한 보호자에게는 다시 보내지 않는다", async () => {
    const { report } = await newReport();
    const t = setup({ mailFails: true });
    expect(await t.deliver(report.id, 1, 1)).toBe("FAILED");
    expect(await t.deliver(report.id, 1, 2)).toBe("FAILED");
    expect(await statusOf(report.id)).toBe("APPROVED");
    expect(t.alerts).toHaveLength(0);
    expect(await t.deliver(report.id, 1, 3)).toBe("PROCESSED");
    expect(await statusOf(report.id)).toBe("DELIVERY_FAILED");
    const agencyRow = (await rowsOf(report.id)).find((row) => row.audience === "AGENCY")!;
    expect(agencyRow).toMatchObject({ status: "DELIVERY_FAILED", lastError: "MAIL_SEND_FAILED", attemptCount: 3 });
    expect(await pushesOf(report.id)).toHaveLength(1);
    expect(t.alerts).toEqual([expect.objectContaining({ kind: "REPORT_DELIVERY_FAILED", subjectId: report.id, reason: "MAIL_SEND_FAILED" })]);

    // 재전송(API가 실패한 줄을 PENDING으로 되돌린 상태): 실패한 줄만 다시 가고 성공하면 DELIVERED, PDF는 다시 만들지 않습니다.
    await db.update(reportDeliveries).set({ status: "PENDING", resendCount: 1 }).where(eq(reportDeliveries.id, agencyRow.id));
    t.state.mailFails = false;
    await t.deliver(report.id, 2);
    expect(await statusOf(report.id)).toBe("DELIVERED");
    expect(t.mails).toHaveLength(1);
    expect(t.htmls).toHaveLength(1);
    expect(await pushesOf(report.id)).toHaveLength(1);
  });

  it("받는 사람이 없으면 APPROVED에서 끝난다", async () => {
    const { report } = await newReport({ guardianCount: 0, approvedAgencyEmail: null });
    const t = setup();
    await t.deliver(report.id);
    expect(await statusOf(report.id)).toBe("APPROVED");
    expect(await rowsOf(report.id)).toHaveLength(0);
  });

  describe("승인 당시의 기관 주소로만 보낸다 (#896, F-RPT-08)", () => {
    const APPROVED_ADDRESS = "approved@example.test";
    const CHANGED_ADDRESS = "changed@example.test";
    let originalAddress: string;

    beforeAll(async () => {
      [{ email: originalAddress }] = (await db.select({ email: agencies.reportEmail }).from(agencies).where(eq(agencies.id, agencyId))) as [{ email: string }];
    });
    afterAll(async () => {
      await db.update(agencies).set({ reportEmail: originalAddress }).where(eq(agencies.id, agencyId));
    });

    it("승인 뒤에 기관 주소를 바꿔도 첫 전송은 승인 당시 주소로 가고, 전달 기록에 그 주소가 남는다. 보호자 줄에는 주소가 없다", async () => {
      await db.update(agencies).set({ reportEmail: APPROVED_ADDRESS }).where(eq(agencies.id, agencyId));
      const { report } = await newReport();
      await db.update(agencies).set({ reportEmail: CHANGED_ADDRESS }).where(eq(agencies.id, agencyId));
      const t = setup();
      await t.deliver(report.id);
      expect(t.mails.map((mail) => mail.to)).toEqual([APPROVED_ADDRESS]);
      const rows = await rowsOf(report.id);
      expect(rows.find((row) => row.audience === "AGENCY")).toMatchObject({ status: "DELIVERED", recipientAddress: APPROVED_ADDRESS });
      expect(rows.find((row) => row.audience === "GUARDIAN")?.recipientAddress).toBeNull();
    });

    it("실패해 다시 보낼 때도 바뀐 주소로 가지 않는다 (재전송)", async () => {
      await db.update(agencies).set({ reportEmail: APPROVED_ADDRESS }).where(eq(agencies.id, agencyId));
      const { report } = await newReport({ guardianCount: 0 });
      const t = setup({ mailFails: true });
      await t.deliver(report.id, 1, 3);
      expect(await statusOf(report.id)).toBe("DELIVERY_FAILED");
      await db.update(agencies).set({ reportEmail: CHANGED_ADDRESS }).where(eq(agencies.id, agencyId));
      const [agencyRow] = await rowsOf(report.id);
      await db.update(reportDeliveries).set({ status: "PENDING", resendCount: 1 }).where(eq(reportDeliveries.id, agencyRow!.id));
      t.state.mailFails = false;
      await t.deliver(report.id, 2);
      expect(t.mails.map((mail) => mail.to)).toEqual([APPROVED_ADDRESS]);
      expect((await rowsOf(report.id))[0]).toMatchObject({ status: "DELIVERED", recipientAddress: APPROVED_ADDRESS });
    });

    it("승인 때 주소가 없었으면 그 뒤에 주소를 넣어도 기관에는 보내지 않는다", async () => {
      await db.update(agencies).set({ reportEmail: "" }).where(eq(agencies.id, agencyId));
      const { report } = await newReport({ guardianCount: 1 });
      await db.update(agencies).set({ reportEmail: CHANGED_ADDRESS }).where(eq(agencies.id, agencyId));
      const t = setup();
      await t.deliver(report.id);
      expect(t.mails).toHaveLength(0);
      expect((await rowsOf(report.id)).map((row) => row.audience)).toEqual(["GUARDIAN"]);
    });

    it("주소를 고정하기 전에 만든 기관 줄(주소 칸이 비어 있음)은 이전처럼 지금의 기관 주소로 보내고 그 주소를 남긴다", async () => {
      await db.update(agencies).set({ reportEmail: APPROVED_ADDRESS }).where(eq(agencies.id, agencyId));
      const { report } = await newReport({ guardianCount: 0 });
      await db.insert(reportDeliveries).values({ reportId: report.id, status: "PENDING", audience: "AGENCY", channel: "EMAIL", agencyId });
      const t = setup();
      await t.deliver(report.id);
      expect(t.mails.map((mail) => mail.to)).toEqual([APPROVED_ADDRESS]);
      expect((await rowsOf(report.id))[0]).toMatchObject({ status: "DELIVERED", recipientAddress: APPROVED_ADDRESS });
    });
  });

  const runJob = (t: ReturnType<typeof setup>, runDate: string) =>
    runReportDeliveryJob({ db, outbox: t.outbox, logger, sendOpsAlert: async (input) => (t.alerts.push(input), { status: "SENT", attempts: 1 }), runDate });

  it("전달 기록이 없는 승인 보고서를 하루 한 번만 다시 등록하고, 처리한 뒤에는 다시 등록하지 않는다", async () => {
    await db.update(reports).set({ status: "DELIVERED" }).where(eq(reports.status, "APPROVED"));
    const { report } = await newReport();
    const t = setup();
    expect(await runJob(t, "2026-12-16")).toEqual({ status: "done", result: { expired: 0, requeued: 1 } });
    // 같은 날 다른 워커가 켜져도 처리 전에 한 번 더 등록하지 않습니다.
    expect(await runJob(t, "2026-12-16")).toEqual({ status: "skipped" });
    await t.deliver(report.id);
    expect(await runJob(t, "2026-12-17")).toEqual({ status: "done", result: { expired: 0, requeued: 0 } });
    expect(t.mails).toHaveLength(1);
  });

  it("전날부터 PENDING인 줄은 DELIVERY_FAILED로 닫고 운영에 알리며, 오늘 것은 둔다", async () => {
    await db.update(reports).set({ status: "DELIVERED" }).where(eq(reports.status, "APPROVED"));
    const stuck = await newReport();
    const fresh = await newReport();
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    await db.insert(reportDeliveries).values([
      { reportId: stuck.report.id, audience: "AGENCY", channel: "EMAIL", agencyId, status: "PENDING", updatedAt: old },
      { reportId: fresh.report.id, audience: "AGENCY", channel: "EMAIL", agencyId, status: "PENDING" },
    ]);
    const t = setup();
    expect(await runJob(t, "2026-12-18")).toEqual({ status: "done", result: { expired: 1, requeued: 0 } });
    expect(await statusOf(stuck.report.id)).toBe("DELIVERY_FAILED");
    expect((await rowsOf(stuck.report.id))[0]).toMatchObject({ status: "DELIVERY_FAILED", lastError: "MAIL_SEND_FAILED" });
    expect(await statusOf(fresh.report.id)).toBe("APPROVED");
    expect(t.alerts).toEqual([expect.objectContaining({ kind: "REPORT_DELIVERY_FAILED", subjectId: stuck.report.id })]);
  });

  it("PDF HTML의 선택지와 시각은 한국어·한국 시간이다", () => {
    const html = renderAgencyReportHtml({
      title: "일일 케어 리포트",
      isTest: false,
      copy: { overallStatus: { health: "CAUTION", meal: "NO_RECORD" }, review: { approvedAt: "2026-12-09T01:30:00.000Z" } },
    });
    for (const text of ["주의", "기록 없음", "2026-12-09 10:30"]) expect(html).toContain(text);
    expect(html).not.toContain("CAUTION");
  });

  it("PDF HTML에는 식별자를 옮기지 않는다", () => {
    const html = renderAgencyReportHtml({ title: "일일 케어 리포트", isTest: false, copy: { visitLogs: [{ visitLogId: "abc-123", serviceName: "방문" }] } });
    expect(html).not.toContain("abc-123");
    expect(html).toContain("방문");
  });
});

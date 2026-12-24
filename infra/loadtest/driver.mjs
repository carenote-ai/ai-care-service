// 긴급 워커 부하 시험. 사건과 1단계 알림을 앱과 같은 함수로 만들고, 가짜 FCM 이 받은 기록과 대조합니다.
// 워커 이미지 안에서 돌립니다(/app/loadtest 에 마운트. README). 결과는 표준 출력의 마지막 줄 JSON.
//
//   node driver.mjs --falls 100                동시 낙상 100건. 사건은 미리 만들고 큐에만 한꺼번에 넣음(워커만 잼)
//   node driver.mjs --falls 100 --live         사건 만들기까지 한꺼번에(사건 번호 잠금 대기 포함)
//   node driver.mjs --falls 600 --rate 10      초당 낙상 10건씩 60초
// 옵션: --delay real|ms(푸시 응답), --guardians 1(대상자마다 보호자 수), --settle 35(끝난 뒤 늦은 중복을 기다리는 초), --db-limit 65,
//       --fail-first n(푸시 앞 n건을 503 으로), --break drop|dup(판정이 고장을 잡는지 보는 용도)
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { createLogger, loadConfigForStartup } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { readTimerDueAt, requestFirstStep } from "@ai-care/shared/escalation";
import { insertWithDisplayNo } from "@ai-care/shared/incident";
import { createOutboxContext, startOutboxRuntime } from "@ai-care/shared/queue";

const { values: o } = parseArgs({
  options: {
    falls: { type: "string" },
    rate: { type: "string", default: "0" },
    live: { type: "boolean", default: false },
    delay: { type: "string", default: "real" },
    guardians: { type: "string", default: "1" },
    settle: { type: "string", default: "35" },
    "db-limit": { type: "string", default: "65" },
    "fail-first": { type: "string", default: "0" },
    break: { type: "string" },
  },
});
const falls = Number(o.falls);
const rate = Number(o.rate);
const guardians = Number(o.guardians);
const settleSec = Number(o.settle);
const dbLimit = Number(o["db-limit"]);
const delay = o.delay === "real" ? "real" : Number(o.delay);
const FCM = process.env.FAKE_FCM_URL ?? "http://fake-fcm:8080";
if (!(falls > 0) || !(rate >= 0) || !(guardians >= 0) || !(settleSec >= 0) || !(dbLimit > 0) || Number.isNaN(delay)) throw new Error("옵션 값을 확인해 주세요");
// 운영 DB·큐를 실수로 가리키면 시작하지 않음
if (!/^\/loadtest\b/.test(new URL(process.env.DB_URL).pathname)) throw new Error("DB 이름이 loadtest 가 아님");
for (const key of ["SQS_EMERGENCY_QUEUE_URL", "SQS_EMERGENCY_DLQ_URL"]) if (!/\/ai-care-loadtest-[^/]+$/.test(process.env[key] ?? "")) throw new Error(`${key}가 시험용 큐가 아님`);

const logger = createLogger({ service: "loadtest", level: "error" });
const { alert } = loadConfigForStartup(logger);
const runtime = startOutboxRuntime({ logger, queues: ["EMERGENCY", "EMERGENCY_DLQ"], publishQueues: ["EMERGENCY"] });
const { db, pool, outbox, sqs } = runtime;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const query = async (text, params) => (await pool.query(text, params)).rows;
const fcm = async (path, body) => (await fetch(FCM + path, body && { method: "POST", body: JSON.stringify(body) })).json();
const q = (list, p) => (list.length ? Math.round(list.toSorted((a, b) => a - b)[Math.ceil(list.length * p) - 1]) : null);
const stats = (list) => ({ n: list.length, p50: q(list, 0.5), p95: q(list, 0.95), max: q(list, 1) });

/** 대상자마다 1차·2차 담당자와 보호자를 따로 둡니다. 모자란 만큼만 더 만듭니다. */
async function seed() {
  const [agency] = (await query("SELECT id FROM agencies WHERE name = 'loadtest'")).length
    ? await query("SELECT id FROM agencies WHERE name = 'loadtest'")
    : await db.insert(schema.agencies).values({ sido: "시험", sigungu: "시험", name: "loadtest", reportEmail: "loadtest@example.test", phone: "02-000-0000" }).returning();
  const have = await query("SELECT count(*)::int AS n FROM recipients WHERE recipient_code LIKE 'LT-%'");
  for (let i = have[0].n; i < falls; i++) {
    await db.transaction(async (tx) => {
      const [r] = await tx.insert(schema.recipients).values({
        recipientCode: `LT-${i}`, name: "시험 대상자", birthDate: "1940-01-01", gender: "F", addressRegion: "시험", addressDetailEnc: "x", phoneEnc: "x", agencyId: agency.id,
        careGroup: "GENERAL", benefitType: "BASIC", isSpecializedSupport: false, serviceStartDate: "2026-12-01", emergencyContactsEnc: "x", healthNotesEnc: "x",
        sleepStart: "22:00", sleepEnd: "06:00", isGuardianAlertEnabled: true, status: "ACTIVE",
      }).returning();
      for (let k = 0; k < 2 + guardians; k++) {
        const isGuardian = k >= 2;
        const [u] = await tx.insert(schema.users).values({
          loginId: `lt-${i}-${k}`, passwordHash: "x", name: "시험 계정", phoneEnc: "x", role: isGuardian ? "GUARDIAN" : "CARE_WORKER", status: "ACTIVE",
          agencyId: isGuardian ? null : agency.id, termsVersion: "v1", termsAgreedAt: new Date(),
        }).returning();
        await tx.insert(schema.pushTokens).values({ userId: u.id, fcmToken: `lt-${u.id}`, platform: "android", isNotificationEnabled: true, isEmergencyChannelEnabled: true });
        if (isGuardian) await tx.insert(schema.guardians).values({ recipientId: r.id, userId: u.id, relationship: "시험", linkedAt: new Date() });
        else await tx.insert(schema.recipientAssignments).values({ recipientId: r.id, userId: u.id, alertPriority: k + 1 });
      }
    });
  }
  const list = await query("SELECT r.id, count(g.id)::int AS guardians FROM recipients r LEFT JOIN guardians g ON g.recipient_id = r.id WHERE recipient_code LIKE 'LT-%' GROUP BY r.id LIMIT $1", [falls]);
  if (list.some((r) => r.guardians !== guardians)) throw new Error("이 DB 는 다른 --guardians 값으로 만들어짐. 시험 DB 를 새로 만드세요");
  return list.map((r) => r.id);
}

/** API 의 낙상 접수(device-events.service.ts)와 같은 순서로 사건·알림·타이머를 만듭니다. */
async function createFall(ctx, recipientId, at) {
  const traceId = randomUUID();
  const incident = await insertWithDisplayNo(ctx.tx, "FALL", at, async (displayNo) => {
    const [row] = await ctx.tx.insert(schema.incidents).values({
      displayNo, recipientId, type: "FALL", status: "NOTIFYING_1ST", escalationMode: "CHAIN", isTest: true, traceId, sourceEventId: randomUUID(),
      detectedAt: at, receivedAt: at, confirmedAt: at, deviceSentAt: at, currentStep: 1, stepEnteredAt: at, timerPhase: "READ", timerDueAt: readTimerDueAt(at, alert),
    }).returning();
    return row;
  });
  await requestFirstStep(ctx, { alert, logger }, { incidentId: incident.id, traceId, recipientId, recipientName: "시험 대상자", isGuardianAlertEnabled: true, cameraLabel: "시험", at });
  return incident.id;
}

/** 1차 알림이 나간 사건은 담당자가 처리한 것으로 닫습니다. 2차·119 로 이어져 다른 메시지가 섞이는 것을 막습니다. */
const closeNotified = () => query("UPDATE incidents SET status = 'RESOLVED', timer_phase = NULL, timer_due_at = NULL WHERE status NOT IN ('RESOLVED','DISMISSED') AND step1_notified_at IS NOT NULL");

async function main() {
  const recipients = await seed();
  await closeNotified(); // 앞 시험이 끝난 뒤 2차로 넘어간 사건
  const left = await query("SELECT count(*)::int AS n FROM incidents WHERE status NOT IN ('RESOLVED','DISMISSED')");
  if (left[0].n > 0) throw new Error(`앞 시험의 열린 사건 ${left[0].n}건이 남음. 시험 DB 를 새로 만드세요`);
  const dlqBefore = await sqs.approximateDepth("EMERGENCY_DLQ");
  await fcm("/reset", { delay, failFirst: Number(o["fail-first"]) });

  // 미리 만들 때는 시작 시각을 앞으로 잡아 둠(사건·타이머 시각이 시작 시각 기준이 되게)
  const prepareMs = o.live ? 1000 : 3000 + falls * 60;
  const t0 = Date.now() + prepareMs;
  const jobs = recipients.map((recipientId, i) => ({ recipientId, at: new Date(t0 + (rate ? (i / rate) * 1000 : 0)), incidentId: null, ids: [], queuedAt: null }));
  if (!o.live) {
    for (const job of jobs) {
      await db.transaction(async (tx) => {
        const ctx = createOutboxContext(tx);
        job.incidentId = await createFall(ctx, job.recipientId, job.at);
        job.ids = [...ctx.pendingIds];
        // 워커의 재발송이 시작 전에 집어 가지 않게 만든 시각을 뒤로 미룸
        await tx.execute(`UPDATE outbox_messages SET created_at = now() + interval '1 hour' WHERE id IN (${job.ids.map((id) => `'${id}'`).join(",")})`);
      });
    }
    if (Date.now() > t0) throw new Error("사건 준비가 시작 시각보다 늦음");
  }

  const samples = [];
  let stop = null;
  let isDone = false;
  const watch = (async () => {
    let over = 0;
    while (!isDone) {
      const [depth, [conn]] = await Promise.all([
        sqs.approximateDepth("EMERGENCY").catch(() => null),
        query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename IS NOT NULL AND usename <> 'rdsadmin'"),
        closeNotified(),
      ]);
      samples.push({ sec: Math.round((Date.now() - t0) / 1000), depth, dbConnections: conn.n });
      over = conn.n >= dbLimit ? over + 1 : 0;
      if (over >= 2) stop ??= `DB 연결 ${conn.n}개(기준 ${dbLimit}개)`;
      await sleep(1000);
    }
  })();
  watch.catch((error) => (stop ??= `관측 실패: ${error.message}`));

  await Promise.all(
    jobs.map(async (job, i) => {
      await sleep(job.at.getTime() - Date.now());
      if (stop) return;
      if (o.live) job.incidentId = await outbox.transaction((ctx) => createFall(ctx, job.recipientId, job.at));
      else await outbox.publishNow(o.break === "drop" && i === 0 ? [] : job.ids);
      job.queuedAt = Date.now();
    }),
  );
  const started = jobs.filter((j) => j.queuedAt);
  const incidentIds = started.map((j) => j.incidentId);
  // 꼭 나가야 하는 알림: 1차 담당자(step 1)와 보호자(step 없음)
  const required = await query("SELECT id, incident_id, step FROM notifications WHERE incident_id = ANY($1) AND (step = 1 OR step IS NULL)", [incidentIds]);
  const accepted = (sends) => {
    const map = new Map();
    for (const s of sends) if (s.ok) map.set(s.id, [...(map.get(s.id) ?? []), s.doneAt]);
    return map;
  };
  if (o.break === "dup") {
    await query("DELETE FROM processed_messages");
    const [row] = await query("SELECT id, envelope FROM outbox_messages WHERE message_type = 'PUSH_SEND' ORDER BY published_at DESC LIMIT 1");
    await query("UPDATE notifications SET status = 'QUEUED' WHERE id = $1", [row.envelope.payload.notificationId]);
    await sqs.send("EMERGENCY", JSON.stringify(row.envelope));
  }
  // 재시도(2초, 5초)와 큐 가시성(30초)을 넘겨도 안 오면 누락으로 봄
  const deadline = Date.now() + 90_000 + required.length * (delay === "real" ? 50 : delay / 10);
  while (!stop && Date.now() < deadline) {
    const got = accepted(await fcm("/sends"));
    const givenUp = new Set((await query("SELECT id FROM notifications WHERE incident_id = ANY($1) AND status = 'FAILED'", [incidentIds])).map((n) => n.id));
    if (required.every((n) => got.has(n.id) || givenUp.has(n.id))) break;
    await sleep(500);
  }
  await sleep(settleSec * 1000);
  isDone = true;
  await watch.catch(() => undefined);
  await closeNotified();

  const sends = await fcm("/sends");
  const map = accepted(sends);
  const jobOf = new Map(started.map((j) => [j.incidentId, j]));
  const latency = (rows) => stats(rows.filter((n) => map.has(n.id)).map((n) => map.get(n.id)[0] - jobOf.get(n.incident_id).at.getTime()));
  const doneAt = [...map.values()].map((v) => v[0]);
  const [failed] = await query("SELECT count(*)::int AS n FROM notifications WHERE incident_id = ANY($1) AND status = 'FAILED'", [incidentIds]);
  const [step2] = await query("SELECT count(*)::int AS n FROM notifications WHERE incident_id = ANY($1) AND step = 2", [incidentIds]);
  const seconds = (Math.max(...doneAt) - Math.min(...started.map((j) => j.at.getTime()))) / 1000;
  const first = latency(required.filter((n) => n.step === 1));
  const result = {
    at: new Date(t0).toISOString(), falls, rate, live: o.live, delay, guardians, stop,
    first, guardian: latency(required.filter((n) => n.step === null)),
    queued: stats(started.map((j) => j.queuedAt - j.at.getTime())), // 큐에 넣기까지. 도구나 사건 번호 잠금이 밀린 정도
    drainSec: Math.round(seconds * 10) / 10, pushPerSec: Math.round((doneAt.length / seconds) * 10) / 10,
    maxDepth: Math.max(...samples.map((s) => s.depth ?? 0)), maxDbConnections: Math.max(...samples.map((s) => s.dbConnections)),
    missing: required.filter((n) => !map.has(n.id)).length + (falls - started.length) * (1 + guardians),
    duplicated: [...map.values()].filter((v) => v.length > 1).length,
    failed: failed.n, dlq: (await sqs.approximateDepth("EMERGENCY_DLQ")) - dlqBefore,
    retried: sends.filter((s) => !s.ok).length, step2: step2.n,
  };
  result.isCorrect = !stop && result.missing === 0 && result.duplicated === 0 && result.failed === 0 && result.dlq === 0;
  result.isWithin10s = result.isCorrect && first.p95 <= 10_000;
  console.error(samples.filter((s) => s.sec >= 0 && s.sec <= seconds + 2).map((s) => `${s.sec}초 큐 ${s.depth} DB ${s.dbConnections}`).join(" | "));
  console.log(JSON.stringify(result));
  return result.isCorrect ? 0 : 1;
}

let code = 1;
try {
  code = await main();
} catch (error) {
  console.error(error);
} finally {
  await runtime.close();
}
process.exit(code);

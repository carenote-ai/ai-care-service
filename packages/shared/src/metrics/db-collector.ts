import { sql, type SQL } from "drizzle-orm";
import type { DbExecutor } from "../queue/outbox.js";
import {
  emergencyCallCapDeferredTotal,
  emergencyCallHoldsTotal,
  emergencyCallsTotal,
  escalationStepNotifiedTotal,
  incidentActionsTotal,
  incidentMismatchTotal,
  PUSH_DELIVERY_LATENCY_BUCKETS,
  pushDeliveredTotal,
  pushDeliveryLatencySeconds,
  pushFailedTotal,
  pushSentTotal,
  recheckResultsTotal,
  testLabel,
} from "./catalog.js";

// `/metrics`를 읽을 때 DB에서 다시 세는 서비스 지표 (명세 02 F-OPS-02, 이슈 #168).
// 긴급 체인 코드 안에서 세지 않고, 체인이 이미 남기는 행(사건·알림·조치·119·사건 이력)을 셉니다.
// 그래서 되돌려진 트랜잭션의 일은 세지 않고, 테스트 사건 표시(`is_test`)를 그대로 라벨로 씁니다.
// 읽기만 합니다. 개인정보 칼럼은 읽지 않고 코드·개수만 읽습니다.

type Executor = Pick<DbExecutor, "execute">;

/** 119 계기 → 경로. 발송 실패(`PUSH_FAILED`)는 DLQ 처리기가 넘긴 것이고, 담당자가 고른 것(`MANUAL`)은 자동 신고가 아닙니다. */
export function emergencyCallVia(trigger: string): "chain" | "dlq" | "manual" {
  if (trigger === "PUSH_FAILED") {
    return "dlq";
  }
  if (trigger === "MANUAL") {
    return "manual";
  }
  return "chain";
}

async function rows<T extends Record<string, unknown>>(
  db: Executor,
  query: SQL,
): Promise<T[]> {
  const result = await db.execute<T>(query);
  return result.rows as T[];
}

const num = (value: unknown): number => Number(value ?? 0);

async function collectSteps(db: Executor): Promise<void> {
  const found = await rows<{
    is_test: boolean;
    step1: unknown;
    step2: unknown;
  }>(
    db,
    sql`SELECT is_test,
          count(*) FILTER (WHERE step1_notified_at IS NOT NULL) AS step1,
          count(*) FILTER (WHERE step2_notified_at IS NOT NULL) AS step2
        FROM incidents GROUP BY is_test`,
  );
  escalationStepNotifiedTotal.reset();
  for (const row of found) {
    escalationStepNotifiedTotal.setTotal(
      { step: "1", test: testLabel(row.is_test) },
      num(row.step1),
    );
    escalationStepNotifiedTotal.setTotal(
      { step: "2", test: testLabel(row.is_test) },
      num(row.step2),
    );
  }
}

async function collectActions(db: Executor): Promise<void> {
  const found = await rows<{
    action_type: string;
    is_test: boolean;
    n: unknown;
  }>(
    db,
    sql`SELECT a.action_type, i.is_test, count(*) AS n
        FROM incident_actions a JOIN incidents i ON i.id = a.incident_id
        GROUP BY a.action_type, i.is_test`,
  );
  incidentActionsTotal.reset();
  for (const row of found) {
    incidentActionsTotal.setTotal(
      { action_type: row.action_type, test: testLabel(row.is_test) },
      num(row.n),
    );
  }
}

async function collectEmergencyCalls(db: Executor): Promise<void> {
  const found = await rows<{ trigger: string; is_test: boolean; n: unknown }>(
    db,
    sql`SELECT c.trigger, i.is_test, count(*) AS n
        FROM emergency_calls c JOIN incidents i ON i.id = c.incident_id
        GROUP BY c.trigger, i.is_test`,
  );
  emergencyCallsTotal.reset();
  for (const row of found) {
    emergencyCallsTotal.setTotal(
      {
        trigger: row.trigger,
        via: emergencyCallVia(row.trigger),
        test: testLabel(row.is_test),
      },
      num(row.n),
    );
  }
}

async function collectPush(db: Executor): Promise<void> {
  const counts = await rows<{
    channel: string;
    is_test: boolean | null;
    sent: unknown;
    delivered: unknown;
    failed: unknown;
  }>(
    db,
    sql`SELECT n.channel, i.is_test,
          count(*) FILTER (WHERE EXISTS (SELECT 1 FROM notification_events e WHERE e.notification_id = n.id AND e.status = 'SENT')) AS sent,
          count(*) FILTER (WHERE EXISTS (SELECT 1 FROM notification_events e WHERE e.notification_id = n.id AND e.status = 'DELIVERED')) AS delivered,
          count(*) FILTER (WHERE n.status = 'FAILED') AS failed
        FROM notifications n LEFT JOIN incidents i ON i.id = n.incident_id
        GROUP BY n.channel, i.is_test`,
  );
  pushSentTotal.reset();
  pushDeliveredTotal.reset();
  pushFailedTotal.reset();
  for (const row of counts) {
    // 같은 라벨(사건 없는 알림의 null과 false)이 두 줄로 올 수 있어 더합니다.
    const labels = { channel: row.channel, test: testLabel(row.is_test) };
    pushSentTotal.setTotal(labels, pushSentTotal.get(labels) + num(row.sent));
    pushDeliveredTotal.setTotal(
      labels,
      pushDeliveredTotal.get(labels) + num(row.delivered),
    );
    pushFailedTotal.setTotal(
      labels,
      pushFailedTotal.get(labels) + num(row.failed),
    );
  }

  const bucketColumns = sql.join(
    PUSH_DELIVERY_LATENCY_BUCKETS.map(
      (bound, i) =>
        sql`count(*) FILTER (WHERE latency <= ${bound}) AS ${sql.raw(`b${i}`)}`,
    ),
    sql`, `,
  );
  const latency = await rows<
    Record<string, unknown> & {
      channel: string;
      is_test: boolean;
      total: unknown;
      sum: unknown;
    }
  >(
    db,
    sql`SELECT channel, is_test, count(*) AS total, coalesce(sum(latency), 0) AS sum, ${bucketColumns}
        FROM (
          SELECT n.channel, coalesce(i.is_test, false) AS is_test,
                 greatest(extract(epoch FROM d.occurred_at - s.occurred_at), 0)::float8 AS latency
          FROM notifications n
          JOIN notification_events s ON s.notification_id = n.id AND s.status = 'SENT'
          JOIN notification_events d ON d.notification_id = n.id AND d.status = 'DELIVERED'
          LEFT JOIN incidents i ON i.id = n.incident_id
        ) t
        GROUP BY channel, is_test`,
  );
  pushDeliveryLatencySeconds.reset();
  for (const row of latency) {
    pushDeliveryLatencySeconds.setSnapshot(
      { channel: row.channel, test: testLabel(row.is_test) },
      {
        cumulativeCounts: PUSH_DELIVERY_LATENCY_BUCKETS.map((_, i) =>
          num(row[`b${i}`]),
        ),
        sum: num(row.sum),
        count: num(row.total),
      },
    );
  }
}

async function collectIncidentEvents(db: Executor): Promise<void> {
  const recheck = await rows<{
    result: string | null;
    is_test: boolean;
    n: unknown;
  }>(
    db,
    sql`SELECT e.detail->>'result' AS result, i.is_test, count(*) AS n
        FROM incident_events e JOIN incidents i ON i.id = e.incident_id
        WHERE e.kind = 'RECHECK'
        GROUP BY 1, 2`,
  );
  recheckResultsTotal.reset();
  for (const row of recheck) {
    recheckResultsTotal.setTotal(
      { result: row.result ?? "NONE", test: testLabel(row.is_test) },
      num(row.n),
    );
  }

  // 한 사건이 여러 번 보류될 수 있어 사건마다 첫 보류만 셉니다.
  const holds = await rows<{
    reason: string | null;
    is_test: boolean;
    n: unknown;
  }>(
    db,
    sql`SELECT reason, is_test, count(*) AS n FROM (
          SELECT DISTINCT ON (e.incident_id) e.detail->>'reason' AS reason, i.is_test
          FROM incident_events e JOIN incidents i ON i.id = e.incident_id
          WHERE e.kind = 'CALL_HOLD'
          ORDER BY e.incident_id, e.occurred_at, e.id
        ) t GROUP BY 1, 2`,
  );
  emergencyCallHoldsTotal.reset();
  for (const row of holds) {
    emergencyCallHoldsTotal.setTotal(
      { reason: row.reason ?? "NONE", test: testLabel(row.is_test) },
      num(row.n),
    );
  }

  const deferred = await rows<{ is_test: boolean; n: unknown }>(
    db,
    sql`SELECT i.is_test, count(DISTINCT e.incident_id) AS n
        FROM incident_events e JOIN incidents i ON i.id = e.incident_id
        WHERE e.kind = 'STEP_CHANGED' AND e.detail->>'reason' = 'SYSTEM_CALL_CAP'
        GROUP BY 1`,
  );
  emergencyCallCapDeferredTotal.reset();
  for (const row of deferred) {
    emergencyCallCapDeferredTotal.setTotal(
      { test: testLabel(row.is_test) },
      num(row.n),
    );
  }

  const mismatch = await rows<{ is_test: boolean; n: unknown }>(
    db,
    sql`SELECT is_test, count(*) AS n FROM incidents WHERE verification = 'MISMATCH' GROUP BY is_test`,
  );
  incidentMismatchTotal.reset();
  for (const row of mismatch) {
    incidentMismatchTotal.setTotal(
      { test: testLabel(row.is_test) },
      num(row.n),
    );
  }
}

/** DB에서 서비스 지표를 다시 셉니다. `MetricsRegistry.setCollector`에 넘깁니다. 하나라도 실패하면 던집니다(그 회차의 나머지 값은 직전 값). */
export async function collectServiceMetricsFromDb(db: Executor): Promise<void> {
  await collectSteps(db);
  await collectActions(db);
  await collectEmergencyCalls(db);
  await collectPush(db);
  await collectIncidentEvents(db);
}

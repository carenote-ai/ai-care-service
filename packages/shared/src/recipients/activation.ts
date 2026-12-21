import type { ActivationMissing } from "@ai-care/contracts";
import { and, eq, isNull, sql } from "drizzle-orm";
import { schema } from "../db/index.js";
import type { DbExecutor } from "../queue/index.js";
import { loadAlertReachability } from "./alert-reachability.js";

// 대상자를 `ACTIVE`로 바꾸는 조건 검사 (명세 02 F-RCP-02 1번, F-RCP-03 3·5번, 01장 2, 부록 B 48번, 이슈 #90 할 일 2).
// 조건: 1·2차와 사회복지사 1명 이상 배정, 수집 동의, 건강정보 처리 동의, 온라인 감지 폰 1대 이상, 1·2차 모두 "수신 가능".

export interface ActivationFacts {
  /** 배정 행들. `role`은 담당자의 역할, `isReachable`은 "수신 가능" 여부 */
  assignments: ReadonlyArray<{ userId: string; role: string; alertPriority: number | null; isReachable: boolean }>;
  collectionConsentedAt: Date | null;
  healthConsentedAt: Date | null;
  onlineDeviceCount: number;
}

/** 순수 계산. 못 채운 조건을 모두 돌려줍니다(비어 있으면 `ACTIVE`로 바꿀 수 있음). */
export function evaluateActivation(facts: ActivationFacts): ActivationMissing[] {
  const missing: ActivationMissing[] = [];
  const primary = facts.assignments.find((row) => row.alertPriority === 1);
  const secondary = facts.assignments.find((row) => row.alertPriority === 2);
  const hasSocialWorker = facts.assignments.some((row) => row.role === "SOCIAL_WORKER");
  if (!primary || !secondary || primary.userId === secondary.userId || !hasSocialWorker) {
    missing.push("ASSIGNMENT");
  }
  if (facts.collectionConsentedAt === null) {
    missing.push("COLLECTION_CONSENT");
  }
  if (facts.healthConsentedAt === null) {
    missing.push("HEALTH_CONSENT");
  }
  if (facts.onlineDeviceCount < 1) {
    missing.push("ONLINE_DEVICE");
  }
  if ((primary && !primary.isReachable) || (secondary && !secondary.isReachable)) {
    missing.push("ALERT_UNREACHABLE");
  }
  return missing;
}

const { devices, recipientAssignments, recipients, users } = schema;

/**
 * 켜져 있는(온라인) 감지 폰 수. 기기 상태가 `ACTIVE`이고 마지막 heartbeat가 `offlineThresholdSec`초 안인 기기입니다.
 * 시각은 DB 시각(`now()`)으로 재고 기기 시각을 믿지 않습니다. 첫 heartbeat 전의 기기는 끊김으로 봅니다.
 * `offlineThresholdSec`은 설정 `device.offline_threshold_sec`입니다.
 */
export async function countOnlineDevices(db: DbExecutor, recipientId: string, offlineThresholdSec: number): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(devices)
    .where(
      and(
        eq(devices.recipientId, recipientId),
        eq(devices.status, "ACTIVE"),
        sql`${devices.lastHeartbeatAt} IS NOT NULL AND ${devices.lastHeartbeatAt} > now() - make_interval(secs => ${offlineThresholdSec}::int)`,
      ),
    );
  return row?.count ?? 0;
}

/** 배정 행과 담당자의 역할, "수신 가능" 여부를 읽습니다. */
export async function loadAssignmentFacts(db: DbExecutor, recipientId: string): Promise<ActivationFacts["assignments"]> {
  const rows = await db
    .select({ userId: recipientAssignments.userId, role: users.role, alertPriority: recipientAssignments.alertPriority })
    .from(recipientAssignments)
    .innerJoin(users, and(eq(users.id, recipientAssignments.userId), isNull(users.deletedAt)))
    .where(eq(recipientAssignments.recipientId, recipientId));
  const reachable = await loadAlertReachability(db, rows.map((row) => row.userId));
  return rows.map((row) => ({ ...row, isReachable: reachable.get(row.userId) ?? false }));
}

/**
 * 대상자의 못 채운 조건을 읽어서 계산합니다(`activationMissing`, 담당자 응답 8-4·2-2). 자동 전환·수동 전환과 같은 `evaluateActivation`입니다.
 * 대상자가 없으면 빈 목록입니다. 상태는 보지 않으니 `PREPARING`일 때만 부르세요.
 */
export async function loadActivationMissing(db: DbExecutor, recipientId: string, offlineThresholdSec: number): Promise<ActivationMissing[]> {
  const [row] = await db
    .select({ collectionConsentedAt: recipients.collectionConsentedAt, healthConsentedAt: recipients.healthConsentedAt })
    .from(recipients)
    .where(eq(recipients.id, recipientId))
    .limit(1);
  if (!row) {
    return [];
  }
  return evaluateActivation({
    assignments: await loadAssignmentFacts(db, recipientId),
    collectionConsentedAt: row.collectionConsentedAt,
    healthConsentedAt: row.healthConsentedAt,
    onlineDeviceCount: await countOnlineDevices(db, recipientId, offlineThresholdSec),
  });
}

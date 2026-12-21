import { schema } from "@ai-care/shared/db";
import { findAlertAssignees as sharedFindAlertAssignees } from "@ai-care/shared/recipients";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";

// 감지 이벤트·사건 생성이 읽고 쓰는 쿼리. 상태 변경은 모두 현재 상태를 조건으로 거는 조건부 업데이트입니다.

const { CHAIN_ACTIVE_STATUSES, deviceHeartbeats, devices, guardians, incidentClips, incidentDevices, incidents, recipients } = schema;

export type IncidentRow = typeof incidents.$inferSelect;
export type IncidentInsert = typeof incidents.$inferInsert;
export type ClipInsert = Omit<typeof incidentClips.$inferInsert, "incidentId">;

export async function findDevice(db: DbExecutor, deviceId: string) {
  const [row] = await db
    .select({
      id: devices.id,
      recipientId: devices.recipientId,
      label: devices.label,
      status: devices.status,
      tokenId: devices.tokenId,
      revokedAt: devices.revokedAt,
      isDemoModeAllowed: devices.isDemoModeAllowed,
      recipientStatus: recipients.status,
    })
    .from(devices)
    .innerJoin(recipients, eq(recipients.id, devices.recipientId))
    .where(eq(devices.id, deviceId))
    .limit(1);
  return row ?? null;
}

/** 기기 경고(`devices.warnings`)에 키와 DB 시각을 남깁니다. 같은 키는 마지막 시각으로 바뀝니다. */
export async function setDeviceWarning(db: DbExecutor, deviceId: string, key: "FALL_EVENT_REJECTED" | "CONFIG_STALE"): Promise<void> {
  await db
    .update(devices)
    .set({ warnings: sql`${devices.warnings} || jsonb_build_object(${key}::text, to_jsonb(now()))` })
    .where(eq(devices.id, deviceId));
}

/**
 * 이 기기가 같은 이벤트 ID로 이미 보낸 기록. 사건을 만든 이벤트(`source_device_id`·`source_event_id`)와 병합된 이벤트(`incident_devices`만) 모두 찾습니다.
 * 다른 기기가 같은 이벤트 ID를 보낸 기록은 이 기기의 것이 아니므로 찾지 않습니다(7장 5, 부록 B 321번).
 */
export async function findReceivedEvent(db: DbExecutor, deviceId: string, eventId: string): Promise<{ incidentId: string; merged: boolean } | null> {
  const [row] = await db
    .select({ incidentId: incidentDevices.incidentId, sourceDeviceId: incidents.sourceDeviceId, sourceEventId: incidents.sourceEventId })
    .from(incidentDevices)
    .innerJoin(incidents, eq(incidents.id, incidentDevices.incidentId))
    .where(and(eq(incidentDevices.eventId, eventId), eq(incidentDevices.deviceId, deviceId)))
    .limit(1);
  if (!row) {
    return null;
  }
  // 다른 기기가 같은 이벤트 ID로 만든 사건에 이 기기의 기록이 병합된 경우도 병합입니다.
  // `source_device_id`가 null인 사건(마이그레이션이 먼저 올라간 뒤 옛 버전이 만든 사건 등)은 이벤트 ID만 봅니다.
  // 이 줄은 이 기기의 카메라 줄이라, 같은 이벤트 ID면 이 기기가 그 사건을 만든 재전송입니다(06장 3-1 "처음 응답 그대로").
  const isSource = row.sourceEventId === eventId && (row.sourceDeviceId === null || row.sourceDeviceId === deviceId);
  return { incidentId: row.incidentId, merged: !isSource };
}

/** DB 시각(트랜잭션 시작 시각). 사건 시각·마감은 이 값으로 잽니다. */
export async function dbNow(db: DbExecutor): Promise<Date> {
  const result = await db.execute<{ now: Date | string }>(sql`SELECT now() AS now`);
  return new Date(result.rows[0]!.now);
}

export async function findRecipient(db: DbExecutor, recipientId: string) {
  const [row] = await db
    .select({ name: recipients.name, isGuardianAlertEnabled: recipients.isGuardianAlertEnabled })
    .from(recipients)
    .where(eq(recipients.id, recipientId))
    .limit(1);
  if (!row) {
    throw new Error("대상자를 찾을 수 없습니다");
  }
  return row;
}

/** 1·2차 담당자. #90 API를 기다리지 않고 #79의 배정 표를 직접 읽습니다(#150). 기기 끊김 알림(#99)과 같은 함수입니다. */
export const findAlertAssignees = sharedFindAlertAssignees;

/** 연결 중인 보호자 전원 */
export async function findLinkedGuardians(db: DbExecutor, recipientId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: guardians.userId })
    .from(guardians)
    .where(and(eq(guardians.recipientId, recipientId), isNull(guardians.unlinkedAt)));
  return rows.map((r) => r.userId);
}

/**
 * 병합 대상과 자동 종료 대상: 체인 진행 중(`NOTIFYING_1ST`·`NOTIFYING_2ND`)과 회복 확인 대기 사건. 최근 것부터.
 * 행을 잠가(FOR UPDATE) 커밋할 때까지 다른 처리(조치·타이머)가 상태를 바꾸지 못하게 합니다. 대상자 잠금은 사건 상태를 바꾸는
 * 모든 경로가 잡지 않으므로, 잠그지 않으면 방금 끝난 사건에 새 낙상이 "추가 감지"로 붙어 알림 없이 사라질 수 있습니다.
 * 다른 처리가 먼저 잠갔으면 그 커밋을 기다린 뒤 바뀐 상태로 다시 고릅니다.
 */
export async function findOpenIncidents(db: DbExecutor, recipientId: string): Promise<IncidentRow[]> {
  return db
    .select()
    .from(incidents)
    .where(and(eq(incidents.recipientId, recipientId), inArray(incidents.status, [...CHAIN_ACTIVE_STATUSES, "RECOVERY_PENDING"])))
    .orderBy(desc(incidents.receivedAt))
    .for("update");
}

export async function insertIncident(db: DbExecutor, values: IncidentInsert): Promise<IncidentRow> {
  const [row] = await db.insert(incidents).values(values).returning();
  if (!row) {
    throw new Error("사건을 만들지 못했습니다");
  }
  return row;
}

/** `incident_devices.shadow_model`에 두는 값: 섀도 낙상 모델의 `version`·`score`만(7장 4-4, 부록 B 319번). 기록용입니다. */
export type ShadowModelValue = NonNullable<(typeof incidentDevices.$inferInsert)["shadowModel"]>;

/** 감지한 카메라 한 줄. `shadowModel`은 그 감지 이벤트의 섀도 모델 결과이고, 없으면 null입니다. */
export async function insertIncidentDevice(db: DbExecutor, values: typeof incidentDevices.$inferInsert): Promise<void> {
  await db.insert(incidentDevices).values(values);
}

export async function insertClip(db: DbExecutor, incidentId: string, clip: ClipInsert): Promise<void> {
  await db.insert(incidentClips).values({ ...clip, incidentId });
}

/** 사건의 좌표를 더 최근 기록의 것으로 바꿉니다. 지금 좌표가 더 최근이면 바꾸지 않습니다. */
export async function replaceClipIfNewer(db: DbExecutor, incidentId: string, clip: ClipInsert): Promise<boolean> {
  const updated = await db
    .update(incidentClips)
    .set(clip)
    .where(and(eq(incidentClips.incidentId, incidentId), lt(incidentClips.startAt, clip.startAt as Date)))
    .returning({ id: incidentClips.id });
  return updated.length > 0;
}

/**
 * 회복 확인 대기 사건을 "새 사건으로 이어짐"으로 끝냅니다(F-ESC-05, F-INC-01 5번). 조건부 업데이트라 이미 바뀐 사건은 건드리지 않습니다.
 * 끝낸 사람은 없습니다(07장 `closed_by`: 새 사건으로 이어진 경우는 null).
 */
export async function closeRecoveryPendingAsNewIncident(db: DbExecutor, incidentIds: string[], nextIncidentId: string, at: Date): Promise<string[]> {
  if (incidentIds.length === 0) {
    return [];
  }
  const rows = await db
    .update(incidents)
    .set({ status: "RESOLVED", closeMethod: "NEW_INCIDENT", closedAt: at, nextIncidentId })
    .where(and(inArray(incidents.id, incidentIds), eq(incidents.status, "RECOVERY_PENDING")))
    .returning({ id: incidents.id });
  return rows.map((r) => r.id);
}

/**
 * 대응 중인 사건(F-DET-04 "대응 중(60분과 연장 시간)"): 119로 넘어가 아직 끝나지 않은 사건, 또는 현장 대응(`VISIT`)·119 신고(`CALL_119`)로 끝난 사건 가운데
 * 열람 시간(`contact_view_until`, 연장 포함)이 남았거나, 끝난 시각에서 `afterCloseMin`분이 지나지 않은 것. 가장 최근 것 하나.
 * 사건 접근 판단(`computeAccess`)의 "대응 중"과 같은 기준입니다. 누움 이벤트를 이 사건에 기록만 하게 하려고 씁니다.
 */
export async function findRespondingIncident(db: DbExecutor, recipientId: string, now: Date, afterCloseMin: number): Promise<IncidentRow | null> {
  const since = new Date(now.getTime() - afterCloseMin * 60_000);
  const [row] = await db
    .select()
    .from(incidents)
    .where(
      and(
        eq(incidents.recipientId, recipientId),
        or(
          // 119로 넘어가 아직 끝나지 않은 사건도 사람이 가는 중이라 대응 중입니다.
          eq(incidents.status, "ESCALATED_119"),
          and(
            eq(incidents.status, "RESOLVED"),
            inArray(incidents.closeMethod, ["VISIT", "CALL_119"]),
            or(gt(incidents.contactViewUntil, now), gte(incidents.closedAt, since)),
          ),
        ),
      ),
    )
    .orderBy(desc(incidents.closedAt))
    .limit(1);
  return row ?? null;
}

/** 진행 중인 장시간 누움 사건을 낙상 체인(1차부터)으로 바꿉니다(F-INC-01 6번). 바뀐 행이 없으면 false. */
export async function switchLyingToChain(db: DbExecutor, incidentId: string, at: Date, timerDueAt: Date): Promise<boolean> {
  const rows = await db
    .update(incidents)
    .set({ escalationMode: "CHAIN", status: "NOTIFYING_1ST", currentStep: 1, stepEnteredAt: at, timerPhase: "READ", timerDueAt })
    .where(
      and(
        eq(incidents.id, incidentId),
        eq(incidents.type, "LYING_LONG"),
        inArray(incidents.status, [...CHAIN_ACTIVE_STATUSES]),
        sql`${incidents.escalationMode} <> 'CHAIN'`,
      ),
    )
    .returning({ id: incidents.id });
  return rows.length > 0;
}

/**
 * 재확인을 기다리는 늦은 기록 사건(다음 동작 `RECHECK`, 단계 없음)을 1차 단계로 시작합니다. 제때 온 낙상이 이 사건에 붙을 때 씁니다.
 * 이미 1차가 시작됐거나 재확인 뒤 처리(#105)가 먼저 바꿨으면 바뀐 행이 없어 false.
 */
export async function startLateRecordChain(db: DbExecutor, incidentId: string, at: Date, timerDueAt: Date): Promise<boolean> {
  const rows = await db
    .update(incidents)
    // 재확인을 기다리지 않게 되므로 재확인 요청 번호를 비웁니다. 남기면 정상 체인 중의 좌표를 재확인 좌표로 검사합니다(#105 독립 검토 3번).
    .set({ currentStep: 1, stepEnteredAt: at, timerPhase: "READ", timerDueAt, recheckRequestId: null, recheckLastSeq: null })
    .where(
      and(
        eq(incidents.id, incidentId),
        eq(incidents.status, "NOTIFYING_1ST"),
        eq(incidents.timerPhase, "RECHECK"),
        isNull(incidents.currentStep),
        isNotNull(incidents.lateBySec),
      ),
    )
    .returning({ id: incidents.id });
  return rows.length > 0;
}

/**
 * 이 기기의 마지막 두 낙상 기록이 모두 점수 불일치였는지. 기록마다 불일치 여부는 같은 트랜잭션에서 남긴
 * 감사 로그(`DEVICE_EVENT_MISMATCH`, `detail.eventId`)로 압니다. 병합된 기록도 셉니다.
 */
export async function isMismatchRepeated(db: DbExecutor, deviceId: string): Promise<boolean> {
  const result = await db.execute<{ is_mismatch: boolean }>(sql`
    SELECT EXISTS (
      SELECT 1 FROM audit_logs a
      WHERE a.action = 'DEVICE_EVENT_MISMATCH' AND a.target_id = d.device_id AND a.detail->>'eventId' = d.event_id::text
    ) AS is_mismatch
    FROM incident_devices d
    WHERE d.device_id = ${deviceId} AND d.event_type = 'FALL_DETECTED'
    ORDER BY d.created_at DESC, d.id DESC
    LIMIT 2`);
  return result.rows.length === 2 && result.rows.every((r) => r.is_mismatch);
}

// ── heartbeat (#99) ────────────────────────────────────────────────────────

/** 폐기가 아닌 인증 실패로 요청이 거부된 때를 적습니다(처음 시각을 지킴). heartbeat가 다시 받아들여지면 지웁니다. */
export async function markAuthFailed(db: DbExecutor, deviceId: string): Promise<void> {
  await db
    .update(devices)
    .set({ authFailedAt: sql`now()` })
    .where(and(eq(devices.id, deviceId), eq(devices.status, "ACTIVE"), isNull(devices.authFailedAt)));
}

/** heartbeat를 받는 동안 이 기기의 상태 행을 잠그고 읽습니다. 낙상 처리의 기기 경고 갱신과 겹치지 않게 합니다. */
export async function lockDeviceState(db: DbExecutor, deviceId: string, offlineThresholdSec: number) {
  const [row] = await db
    .select({
      warnings: devices.warnings,
      recipientId: devices.recipientId,
      status: devices.status,
      // 지금 받는 heartbeat 전에 켜져 있었는지(`countOnlineDevices`와 같은 기준, DB 시각). 첫 heartbeat 전이면 끊김입니다.
      wasOnline: sql<boolean>`(${devices.lastHeartbeatAt} IS NOT NULL AND ${devices.lastHeartbeatAt} > now() - make_interval(secs => ${offlineThresholdSec}::int))`,
    })
    .from(devices)
    .where(eq(devices.id, deviceId))
    .for("update");
  return row ?? null;
}

export interface HeartbeatValues {
  batteryPct: number;
  isCharging: boolean;
  temperatureC: number | null;
  actualFps: number;
  isCameraOk: boolean;
  isWsConnected: boolean;
  isTooDark: boolean;
  appVersion: string;
  pendingEventCount: number;
  clockSkewSec: number;
  /** 서버 시각으로 고친 마지막 움직임 시각. 없으면 바꾸지 않습니다. */
  lastMotionAt: Date | null;
  /** 바뀐 때만 옵니다. 로그에 남기지 않습니다. */
  fcmToken: string | null;
  warnings: Record<string, string>;
}

/**
 * heartbeat 한 건을 기기 상태에 반영하고 이력을 남깁니다(같은 트랜잭션).
 * 카메라가 정상이면 끊김 상태(시작 시각·알림 단계)를 풉니다. 카메라 실패가 실려 오면 끊김과 같으므로 풀지 않습니다.
 */
export async function applyHeartbeat(db: DbExecutor, deviceId: string, now: Date, values: HeartbeatValues): Promise<void> {
  await db
    .update(devices)
    .set({
      lastHeartbeatAt: now,
      lastBatteryPct: values.batteryPct,
      lastIsCharging: values.isCharging,
      lastTemperatureC: values.temperatureC,
      lastActualFps: values.actualFps,
      isTooDark: values.isTooDark,
      appVersion: values.appVersion,
      pendingEventCount: values.pendingEventCount,
      clockSkewSec: values.clockSkewSec,
      authFailedAt: null,
      warnings: values.warnings,
      ...(values.lastMotionAt ? { lastMotionAt: sql`GREATEST(${devices.lastMotionAt}, ${values.lastMotionAt.toISOString()}::timestamptz)` } : {}),
      ...(values.fcmToken ? { fcmToken: values.fcmToken } : {}),
      ...(values.isCameraOk ? { offlineSince: null, offlineNoticeStage: null, offlineNotifiedAt: null } : {}),
    })
    .where(eq(devices.id, deviceId));
  await db.insert(deviceHeartbeats).values({
    deviceId,
    receivedAt: now,
    batteryPct: values.batteryPct,
    isCharging: values.isCharging,
    temperatureC: values.temperatureC,
    actualFps: values.actualFps,
    isCameraOk: values.isCameraOk,
    isWsConnected: values.isWsConnected,
    isTooDark: values.isTooDark,
  });
}

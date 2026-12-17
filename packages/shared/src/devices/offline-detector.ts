import { and, eq, sql } from "drizzle-orm";
import type { DetectionConfig } from "../config/schema.js";
import { schema } from "../db/index.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/index.js";
import type { Outbox, OutboxDatabase } from "../queue/index.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import { findAlertAssignees } from "../recipients/alert-assignees.js";
import { noRecipientPhones, type RecipientPhoneDirectory } from "../recipients/recipient-phones.js";

// 끊김 감지와 단계별 알림 (명세 02 F-DEV-04 3·4번, 이슈 #99 할 일 2·3·7·9·10).
// 끊김: 마지막 heartbeat가 `device.offline_threshold_sec` 이상 지났거나, 카메라 실패가 실린 heartbeat가 이어지는 기기.
// 단계: 끊김이 되면 1차 담당자에게 일반 푸시(`DEVICE_OFFLINE`) → 끊김이 `device.offline_escalate_min`을 넘으면 1·2차에게 다시 + 관리자(Discord, 기기 번호만)
// → 그 뒤 `device.offline_repeat_hour`마다 한 번. 시각은 모두 DB 시각(`now()`)으로 재고, 상태 변경은 현재 값을 조건으로 건 업데이트로만 합니다.
// 여러 프로그램이 함께 돌려도 같은 단계는 한 번만 나갑니다(조건부 업데이트가 0행이면 보내지 않음).

const { devices, incidents, recipients } = schema;

/** `devices.offline_notice_stage`의 값. 명세에 이름이 없어 이 이슈가 정했습니다. */
export const OFFLINE_NOTICE_STAGES = {
  /** 끊김이 되었을 때(3분): 1차 담당자 */
  OFFLINE: "OFFLINE",
  /** 끊김이 `device.offline_escalate_min`을 넘었을 때(30분): 1·2차 + 관리자 */
  ESCALATED: "ESCALATED",
  /** 그 뒤 `device.offline_repeat_hour`마다: 1·2차 + 관리자 */
  DAILY: "DAILY",
} as const;
export type OfflineNoticeStage = (typeof OFFLINE_NOTICE_STAGES)[keyof typeof OFFLINE_NOTICE_STAGES];

export interface OfflineCheckDeps {
  db: OutboxDatabase;
  outbox: Outbox;
  config: Pick<DetectionConfig, "device">;
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
  /**
   * 대상자 폰(#169). 끊김이 `device.offline_escalate_min`을 넘는 단계에서 그 대상자의 대상자 폰에 카메라 꺼짐 안내(`DEVICE_OFFLINE`, 일반)를 한 번 보냅니다
   * (02 F-DEV-04, 05장 12, 화면 `RC-010`, G-101, #170). 생략하면 대상자 폰이 없는 것으로 봅니다.
   */
  recipientPhones?: RecipientPhoneDirectory;
  /** 켜진 직후 유예(F-OPS-04 3번). 유예 안이면 이번 점검을 건너뜁니다. 보통 `() => isWithinStartupGrace(device.offline_threshold_sec)` */
  isWithinGrace?: () => boolean;
  traceId?: string;
}

export interface OfflineCheckResult {
  /** 유예 중이라 건너뛰었는지 */
  isSkipped: boolean;
  /** 이번 점검에서 새로 끊김이 된 기기 수 */
  markedOffline: number;
  /** 이번 점검에서 알림 단계를 하나 올린 기기 수 */
  noticesSent: number;
}

/** 끊김 조건. `devices` 별칭 없이 쓰는 SQL 조각이라 `where` 안에서 그대로 씁니다. */
function offlineCondition(thresholdSec: number) {
  return sql`(${devices.lastHeartbeatAt} <= now() - make_interval(secs => ${thresholdSec}::int) OR ${devices.warnings} ? 'CAMERA_FAILED')`;
}

/** 진행 중인 체인 사건이 있는 대상자의 끊김은 "상태를 볼 수 없음"(#129)이 다룹니다. 알림만 미룹니다. */
const hasActiveChainIncident = sql`EXISTS (SELECT 1 FROM ${incidents} i WHERE i.recipient_id = ${devices.recipientId} AND i.status IN ('NOTIFYING_1ST', 'NOTIFYING_2ND', 'RECOVERY_PENDING'))`;

export async function runOfflineCheck(deps: OfflineCheckDeps): Promise<OfflineCheckResult> {
  const { db, logger } = deps;
  const device = deps.config.device;
  const traceId = deps.traceId ?? "offline-check";
  if (deps.isWithinGrace?.()) {
    return { isSkipped: true, markedOffline: 0, noticesSent: 0 };
  }

  // 1) 새로 끊김이 된 기기에 끊김 시작 시각을 적습니다. 첫 heartbeat 전의 기기와 활성이 아닌 대상자의 기기는 알리지 않습니다.
  //    서버가 꺼지기 전에 정상이던 기기는 꺼진 시각을 알 수 없어 마지막 신호 시각이 시작 시각이고, 알림은 처음 단계부터 밟습니다.
  const marked = await db
    .update(devices)
    .set({
      offlineSince: sql`LEAST(
        CASE WHEN ${devices.lastHeartbeatAt} <= now() - make_interval(secs => ${device.offline_threshold_sec}::int) THEN ${devices.lastHeartbeatAt} END,
        CASE WHEN ${devices.warnings} ? 'CAMERA_FAILED' THEN (${devices.warnings} ->> 'CAMERA_FAILED')::timestamptz END)`,
      offlineNoticeStage: null,
      offlineNotifiedAt: null,
    })
    .where(
      and(
        eq(devices.status, "ACTIVE"),
        sql`${devices.offlineSince} IS NULL`,
        sql`${devices.lastHeartbeatAt} IS NOT NULL`,
        offlineCondition(device.offline_threshold_sec),
        sql`EXISTS (SELECT 1 FROM ${recipients} r WHERE r.id = ${devices.recipientId} AND r.status = 'ACTIVE')`,
      ),
    )
    .returning({ id: devices.id });
  if (marked.length > 0) {
    logger.info("기기 끊김 시작 기록", { traceId, count: marked.length });
  }

  // 2) 끊김 중인 기기마다 알림 단계를 하나씩 올립니다.
  const due = await db
    .select({
      id: devices.id,
      recipientId: devices.recipientId,
      stage: devices.offlineNoticeStage,
      offlineSince: devices.offlineSince,
    })
    .from(devices)
    .where(
      and(
        eq(devices.status, "ACTIVE"),
        sql`${devices.offlineSince} IS NOT NULL`,
        sql`EXISTS (SELECT 1 FROM ${recipients} r WHERE r.id = ${devices.recipientId} AND r.status = 'ACTIVE')`,
        sql`NOT (${hasActiveChainIncident})`,
      ),
    );

  let noticesSent = 0;
  for (const row of due) {
    try {
      if (await advanceStage(row, deps, traceId)) {
        noticesSent += 1;
      }
    } catch (error) {
      logger.error("기기 끊김 알림 처리 실패", { traceId, deviceId: row.id, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  }
  return { isSkipped: false, markedOffline: marked.length, noticesSent };
}

interface DueRow {
  id: string;
  recipientId: string;
  stage: string | null;
  offlineSince: Date | null;
}

/** 다음에 보낼 단계가 있으면 조건부로 단계를 올리고 알림을 만듭니다. 올렸으면 true. */
async function advanceStage(row: DueRow, deps: OfflineCheckDeps, traceId: string): Promise<boolean> {
  const { db, outbox, sendOpsAlert } = deps;
  const device = deps.config.device;
  const escalateMs = device.offline_escalate_min * 60_000;
  const repeatMs = device.offline_repeat_hour * 3_600_000;

  // 경과 시간은 DB 시각으로 잽니다. 서버가 꺼져 있던 시간도 넣습니다(회의1202 26번).
  const [clock] = await db
    .select({
      sinceMs: sql<number>`(EXTRACT(EPOCH FROM (now() - ${devices.offlineSince})) * 1000)::float8`,
      noticeAgeMs: sql<number | null>`(EXTRACT(EPOCH FROM (now() - ${devices.offlineNotifiedAt})) * 1000)::float8`,
    })
    .from(devices)
    .where(eq(devices.id, row.id));
  if (!clock || row.offlineSince === null) {
    return false;
  }

  let next: OfflineNoticeStage | null = null;
  if (row.stage === null) {
    next = OFFLINE_NOTICE_STAGES.OFFLINE;
  } else if (row.stage === OFFLINE_NOTICE_STAGES.OFFLINE && clock.sinceMs >= escalateMs) {
    next = OFFLINE_NOTICE_STAGES.ESCALATED;
  } else if (
    (row.stage === OFFLINE_NOTICE_STAGES.ESCALATED || row.stage === OFFLINE_NOTICE_STAGES.DAILY) &&
    clock.noticeAgeMs !== null &&
    clock.noticeAgeMs >= repeatMs
  ) {
    next = OFFLINE_NOTICE_STAGES.DAILY;
  }
  if (next === null) {
    return false;
  }

  const stage = next;
  const isEscalation = stage !== OFFLINE_NOTICE_STAGES.OFFLINE;
  const sentCount = await outbox.transaction(async (ctx) => {
    // 현재 단계를 조건으로 거는 업데이트: 다른 프로그램이 먼저 올렸거나 그 사이 heartbeat가 와서 끊김이 풀렸으면 0행이라 보내지 않습니다.
    const changed = await ctx.tx
      .update(devices)
      .set({ offlineNoticeStage: stage, offlineNotifiedAt: sql`now()` })
      .where(
        and(
          eq(devices.id, row.id),
          sql`${devices.offlineSince} IS NOT NULL`,
          row.stage === null ? sql`${devices.offlineNoticeStage} IS NULL` : eq(devices.offlineNoticeStage, row.stage),
        ),
      )
      .returning({ id: devices.id });
    if (changed.length === 0) {
      return -1;
    }
    const { first, second } = await findAlertAssignees(ctx.tx, row.recipientId);
    const targets = isEscalation ? [first, second] : [first];
    let count = 0;
    for (const userId of new Set(targets)) {
      if (userId) {
        await requestGeneralNotification(ctx, { userId, type: "DEVICE_OFFLINE", reference: { kind: "recipient", id: row.recipientId }, traceId });
        count += 1;
      }
    }
    if (count === 0) {
      deps.logger.warn("끊김 알림을 받을 담당자가 없음", { traceId, deviceId: row.id, stage });
    }
    // 대상자 본인에게는 30분 단계에서 한 번만(그 뒤 반복 단계에는 보내지 않음, G-101).
    if (stage === OFFLINE_NOTICE_STAGES.ESCALATED) {
      for (const phoneId of await (deps.recipientPhones ?? noRecipientPhones).listActivePhones(ctx.tx, row.recipientId)) {
        await requestGeneralNotification(ctx, { recipientDeviceId: phoneId, type: "DEVICE_OFFLINE", reference: { kind: "recipient", id: row.recipientId }, traceId });
      }
    }
    return count;
  });
  if (sentCount < 0) {
    return false;
  }

  deps.logger.info("기기 끊김 알림 단계", { traceId, deviceId: row.id, stage, recipients: sentCount });
  if (isEscalation) {
    // 관리자는 운영팀이므로 Discord로 알립니다. 기기 번호만 싣고 이름은 싣지 않습니다(02 F-DEV-04 4번).
    // 같은 끊김의 같은 단계는 한 번만 가도록 끊김 시작 시각과 몇 번째 반복인지를 구분 값으로 합니다(알림에는 싣지 않음).
    const repeatNo = stage === OFFLINE_NOTICE_STAGES.DAILY ? Math.floor(clock.sinceMs / repeatMs) : 0;
    await sendOpsAlert({
      kind: "DEVICE_OFFLINE_30MIN",
      subjectId: row.id,
      reason: stage === OFFLINE_NOTICE_STAGES.ESCALATED ? "OFFLINE_ESCALATED" : "OFFLINE_REPEAT",
      discriminator: `${stage}:${row.offlineSince.getTime()}:${repeatNo}`,
      traceId,
    });
  }
  return true;
}

export interface OfflineDetectorHandle {
  stop(): Promise<void>;
}

/**
 * `device.heartbeat_interval_sec`마다 점검을 돌립니다(끊김 점검 전용 주기 키가 없어 heartbeat 주기를 씁니다. PR 본문 "확인이 필요한 점").
 * 한 번이 끝나기 전에 다음 점검이 겹치지 않게 하고, 실패해도 던지지 않고 로그만 남깁니다.
 */
export function startOfflineDetector(deps: OfflineCheckDeps): OfflineDetectorHandle {
  let isRunning = false;
  let current: Promise<void> = Promise.resolve();
  const tick = (): void => {
    if (isRunning) {
      return;
    }
    isRunning = true;
    current = runOfflineCheck(deps)
      .then(() => undefined)
      .catch((error: unknown) => {
        deps.logger.error("기기 끊김 점검 실패", { reason: error instanceof Error ? error.name : "UNKNOWN" });
      })
      .finally(() => {
        isRunning = false;
      });
  };
  const timer = setInterval(tick, deps.config.device.heartbeat_interval_sec * 1000);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      await current;
    },
  };
}

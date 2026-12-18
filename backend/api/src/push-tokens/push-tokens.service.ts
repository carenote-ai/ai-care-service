import type {
  PushTokenRegisterRequest,
  PushTokenRegisterResponse,
  PushTokenUpdateRequest,
  PushTokenUpdateResponse,
} from "@ai-care/contracts";
import { appErrorOf } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { createOutboxContext, type DbExecutor, type Outbox } from "@ai-care/shared/queue";
import { tryActivateRecipient, type ActivationTrigger } from "@ai-care/shared/recipients";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { deletePushToken } from "../auth/auth.repository.js";

// 푸시 토큰 등록·알림 설정 보고·삭제 (명세 02 F-AUTH-06, 이슈 #97).
// 같은 `fcm_token`이 이미 있으면 그 행의 소유 사용자와 알림 설정을 지금 사용자로 덮어씁니다(기기를 다른 계정이 쓰게 된 경우).
// 한 문장(`INSERT ... ON CONFLICT DO UPDATE`)이라 같은 토큰의 등록이 겹쳐도 행은 하나입니다.
// 토큰 값은 로그·오류 메시지에 남기지 않습니다. 이 파일은 로그를 쓰지 않습니다.

const { pushTokens, recipientAssignments, recipients } = schema;

/**
 * 운영 중 자동 전환(F-RCP-02 7번, #956). 1·2차 담당자의 토큰 등록과 알림 권한 재개 보고가 "수신 불가"를 풀 수 있어, 그 담당자가 1·2차인
 * 준비 중(`PREPARING`) 대상자마다 조건을 다시 검사합니다. 없으면(시험·일부 구성) 검사하지 않습니다.
 */
export interface ActivationHook {
  outbox: Pick<Outbox, "publishNow">;
  /** 설정 `device.offline_threshold_sec` */
  offlineThresholdSec: number;
  traceId: string;
}

async function reevaluateActivation(tx: DbExecutor, hook: ActivationHook, userId: string, trigger: ActivationTrigger): Promise<readonly string[]> {
  const rows = await tx
    .select({ id: recipients.id })
    .from(recipientAssignments)
    .innerJoin(recipients, eq(recipients.id, recipientAssignments.recipientId))
    .where(
      and(
        eq(recipientAssignments.userId, userId),
        inArray(recipientAssignments.alertPriority, [1, 2]),
        eq(recipients.status, "PREPARING"),
        isNull(recipients.deletedAt),
      ),
    );
  const ctx = createOutboxContext(tx);
  for (const id of [...new Set(rows.map((row) => row.id))].sort()) {
    await tryActivateRecipient(ctx, { recipientId: id, offlineThresholdSec: hook.offlineThresholdSec, trigger, traceId: hook.traceId });
  }
  return ctx.pendingIds;
}

/**
 * 푸시 토큰의 주인. 담당자·보호자는 사용자, 대상자 폰(F-AUTH-11, #169)은 `recipient_devices` 행입니다.
 * `push_tokens`는 둘 중 하나만 채웁니다(`push_tokens_owner_check`).
 */
export type PushTokenOwner = { userId: string } | { recipientDeviceId: string };

const ownerValues = (owner: PushTokenOwner) =>
  "userId" in owner ? { userId: owner.userId, recipientDeviceId: null } : { userId: null, recipientDeviceId: owner.recipientDeviceId };
const ownerCondition = (owner: PushTokenOwner) =>
  "userId" in owner ? eq(pushTokens.userId, owner.userId) : eq(pushTokens.recipientDeviceId, owner.recipientDeviceId);

export async function registerPushToken(
  db: NodePgDatabase<typeof schema>,
  owner: PushTokenOwner,
  body: PushTokenRegisterRequest,
  hook?: ActivationHook,
): Promise<PushTokenRegisterResponse> {
  if (!hook || !("userId" in owner)) {
    return insertPushToken(db, owner, body);
  }
  const { response, pendingIds } = await db.transaction(async (tx) => {
    const response = await insertPushToken(tx, owner, body);
    return { response, pendingIds: await reevaluateActivation(tx, hook, owner.userId, "PUSH_TOKEN_REGISTERED") };
  });
  await hook.outbox.publishNow(pendingIds);
  return response;
}

async function insertPushToken(db: DbExecutor, owner: PushTokenOwner, body: PushTokenRegisterRequest): Promise<PushTokenRegisterResponse> {
  const [row] = await db
    .insert(pushTokens)
    .values({
      ...ownerValues(owner),
      fcmToken: body.fcmToken,
      platform: body.platform,
      isNotificationEnabled: body.isNotificationEnabled,
      isEmergencyChannelEnabled: body.isEmergencyChannelEnabled,
      settingsReportedAt: sql`now()`,
    })
    .onConflictDoUpdate({
      target: pushTokens.fcmToken,
      set: {
        ...ownerValues(owner),
        platform: body.platform,
        isNotificationEnabled: body.isNotificationEnabled,
        isEmergencyChannelEnabled: body.isEmergencyChannelEnabled,
        lastSeenAt: sql`now()`,
        settingsReportedAt: sql`now()`,
      },
    })
    .returning({ id: pushTokens.id });
  return { pushTokenId: row!.id };
}

/** 알림 권한과 "긴급" 채널 상태를 보고받습니다(F-AUTH-06 5번). 본인 토큰이 아니면 없는 것과 같은 404입니다. */
export async function updatePushToken(
  db: NodePgDatabase<typeof schema>,
  owner: PushTokenOwner,
  pushTokenId: string,
  body: PushTokenUpdateRequest,
  hook?: ActivationHook,
): Promise<PushTokenUpdateResponse> {
  if (!hook || !("userId" in owner) || !body.isNotificationEnabled || !body.isEmergencyChannelEnabled) {
    return applyPushTokenSettings(db, owner, pushTokenId, body);
  }
  const { response, pendingIds } = await db.transaction(async (tx) => {
    const response = await applyPushTokenSettings(tx, owner, pushTokenId, body);
    return { response, pendingIds: await reevaluateActivation(tx, hook, owner.userId, "PUSH_SETTINGS_REPORTED") };
  });
  await hook.outbox.publishNow(pendingIds);
  return response;
}

async function applyPushTokenSettings(db: DbExecutor, owner: PushTokenOwner, pushTokenId: string, body: PushTokenUpdateRequest): Promise<PushTokenUpdateResponse> {
  const [row] = await db
    .update(pushTokens)
    .set({
      isNotificationEnabled: body.isNotificationEnabled,
      isEmergencyChannelEnabled: body.isEmergencyChannelEnabled,
      lastSeenAt: sql`now()`,
      settingsReportedAt: sql`now()`,
    })
    .where(and(eq(pushTokens.id, pushTokenId), ownerCondition(owner)))
    .returning({ id: pushTokens.id });
  if (!row) throw appErrorOf("RESOURCE_NOT_FOUND");
  return { pushTokenId: row.id };
}

/** 본인의 푸시 토큰을 지웁니다. 본인 토큰이 아니면 없는 것과 같은 404입니다. */
export async function removePushToken(db: NodePgDatabase<typeof schema>, owner: PushTokenOwner, pushTokenId: string): Promise<void> {
  const rows =
    "userId" in owner
      ? await deletePushToken(db, owner.userId, pushTokenId)
      : (await db.delete(pushTokens).where(and(eq(pushTokens.id, pushTokenId), ownerCondition(owner))).returning({ id: pushTokens.id })).length;
  if (rows === 0) throw appErrorOf("RESOURCE_NOT_FOUND");
}

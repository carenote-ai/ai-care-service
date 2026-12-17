import type {
  PushTokenRegisterRequest,
  PushTokenRegisterResponse,
  PushTokenUpdateRequest,
  PushTokenUpdateResponse,
} from "@ai-care/contracts";
import { appErrorOf } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { and, eq, sql } from "drizzle-orm";
import { deletePushToken } from "../auth/auth.repository.js";

// 푸시 토큰 등록·알림 설정 보고·삭제 (명세 02 F-AUTH-06, 이슈 #97).
// 같은 `fcm_token`이 이미 있으면 그 행의 소유 사용자와 알림 설정을 지금 사용자로 덮어씁니다(기기를 다른 계정이 쓰게 된 경우).
// 한 문장(`INSERT ... ON CONFLICT DO UPDATE`)이라 같은 토큰의 등록이 겹쳐도 행은 하나입니다.
// 토큰 값은 로그·오류 메시지에 남기지 않습니다. 이 파일은 로그를 쓰지 않습니다.

const { pushTokens } = schema;

export async function registerPushToken(
  db: NodePgDatabase<typeof schema>,
  userId: string,
  body: PushTokenRegisterRequest,
): Promise<PushTokenRegisterResponse> {
  const [row] = await db
    .insert(pushTokens)
    .values({
      userId,
      fcmToken: body.fcmToken,
      platform: body.platform,
      isNotificationEnabled: body.isNotificationEnabled,
      isEmergencyChannelEnabled: body.isEmergencyChannelEnabled,
      settingsReportedAt: sql`now()`,
    })
    .onConflictDoUpdate({
      target: pushTokens.fcmToken,
      set: {
        userId,
        recipientDeviceId: null,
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
  userId: string,
  pushTokenId: string,
  body: PushTokenUpdateRequest,
): Promise<PushTokenUpdateResponse> {
  const [row] = await db
    .update(pushTokens)
    .set({
      isNotificationEnabled: body.isNotificationEnabled,
      isEmergencyChannelEnabled: body.isEmergencyChannelEnabled,
      lastSeenAt: sql`now()`,
      settingsReportedAt: sql`now()`,
    })
    .where(and(eq(pushTokens.id, pushTokenId), eq(pushTokens.userId, userId)))
    .returning({ id: pushTokens.id });
  if (!row) throw appErrorOf("RESOURCE_NOT_FOUND");
  return { pushTokenId: row.id };
}

/** 본인의 푸시 토큰을 지웁니다. 본인 토큰이 아니면 없는 것과 같은 404입니다. */
export async function removePushToken(db: NodePgDatabase<typeof schema>, userId: string, pushTokenId: string): Promise<void> {
  if ((await deletePushToken(db, userId, pushTokenId)) === 0) throw appErrorOf("RESOURCE_NOT_FOUND");
}

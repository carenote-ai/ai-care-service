import type { PushTokenRegisterRequest, PushTokenRegisterResponse } from "@ai-care/contracts";
import { schema } from "@ai-care/shared/db";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { sql } from "drizzle-orm";

// 푸시 토큰 등록 (명세 02 F-AUTH-06, 이슈 #97 중간발표 범위).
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

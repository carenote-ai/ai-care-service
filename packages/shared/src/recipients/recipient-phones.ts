import { and, asc, eq, isNull } from "drizzle-orm";
import { recipientDevices } from "../db/schema/index.js";
import type { DbExecutor } from "../queue/outbox.js";

// 대상자 폰(F-AUTH-11) 목록. 본인 확인(`SELF_CHECK`, F-INC-12)과 카메라 꺼짐 안내(`DEVICE_OFFLINE`, F-DEV-04)를 대상자 폰에 보낼 때 씁니다(#170).
// 서버(API·워커)는 `recipientPhonesFromDb`를 넘깁니다. `noRecipientPhones`(빈 목록)는 대상자 폰이 없는 환경과 시험의 기본값입니다.

/** 대상자의 사용 중인 대상자 폰 ID. 부르는 쪽 트랜잭션으로 읽습니다. */
export interface RecipientPhoneDirectory {
  listActivePhones(db: DbExecutor, recipientId: string): Promise<string[]>;
}

export const noRecipientPhones: RecipientPhoneDirectory = { listActivePhones: async () => [] };

/** `recipient_devices`에서 연결을 끊지 않은(`revoked_at` 없음) 폰만 읽습니다. 끊은 폰에는 보내지 않습니다. 오래된 등록부터 정해진 순서로 돌려줍니다. */
export const recipientPhonesFromDb: RecipientPhoneDirectory = {
  async listActivePhones(db, recipientId) {
    const rows = await db
      .select({ id: recipientDevices.id })
      .from(recipientDevices)
      .where(and(eq(recipientDevices.recipientId, recipientId), isNull(recipientDevices.revokedAt)))
      .orderBy(asc(recipientDevices.registeredAt), asc(recipientDevices.id));
    return rows.map((row) => row.id);
  },
};

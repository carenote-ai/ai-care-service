import type { DbExecutor } from "../queue/outbox.js";

// 대상자 폰(F-AUTH-11) 목록. 본인 확인(`SELF_CHECK`, F-INC-12)과 카메라 꺼짐 안내(`DEVICE_OFFLINE`, F-DEV-04)를 대상자 폰에 보낼 때 씁니다(#170).
// 대상자 폰 표(`recipient_devices`)와 토큰은 #169가 만듭니다. 그 전에는 빈 목록(`noRecipientPhones`)이라 대상자 폰에는 아무것도 보내지 않습니다.

/** 대상자의 사용 중인 대상자 폰 ID. 부르는 쪽 트랜잭션으로 읽습니다. */
export interface RecipientPhoneDirectory {
  listActivePhones(db: DbExecutor, recipientId: string): Promise<string[]>;
}

export const noRecipientPhones: RecipientPhoneDirectory = { listActivePhones: async () => [] };

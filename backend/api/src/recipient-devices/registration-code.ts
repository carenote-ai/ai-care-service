import { appErrorOf } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, eq, isNull, sql } from "drizzle-orm";
import { hashDeviceRegistrationCode } from "../devices/registration-code.js";

// 대상자 폰 등록 코드(QR)의 검증과 사용 처리 (명세 02 F-AUTH-11, 07장 4-2, 이슈 #169).
// 코드 생성·해시는 감지 기기 등록 코드와 같은 함수(`devices/registration-code.ts`)를 씁니다(같은 일을 하는 코드를 새로 만들지 않음).
// 만료·사용 여부는 DB 시각(`now()`)으로 잽니다.

const { recipientRegistrationCodes, recipients } = schema;

export interface VerifiedRecipientRegistrationCode {
  codeId: string;
  recipientId: string;
}

/**
 * 코드를 검증합니다. 통과하면 코드가 묶인 대상자를 돌려줍니다.
 * - 쓴 코드: 409 `REGISTRATION_CODE_USED` (만료 시각이 지나도 쓴 코드는 USED)
 * - 만료된 코드와 없는 코드, 대상자가 지워진 코드: 409 `REGISTRATION_CODE_EXPIRED` (코드가 있는지 없는지 알려 주지 않음)
 */
export async function verifyRecipientRegistrationCode(db: DbExecutor, code: string): Promise<VerifiedRecipientRegistrationCode> {
  const [row] = await db
    .select({
      id: recipientRegistrationCodes.id,
      recipientId: recipientRegistrationCodes.recipientId,
      usedAt: recipientRegistrationCodes.usedAt,
      isExpired: sql<boolean>`${recipientRegistrationCodes.expiresAt} <= now()`,
    })
    .from(recipientRegistrationCodes)
    .innerJoin(recipients, and(eq(recipients.id, recipientRegistrationCodes.recipientId), isNull(recipients.deletedAt)))
    .where(eq(recipientRegistrationCodes.codeHash, hashDeviceRegistrationCode(code)))
    .limit(1);
  if (!row) {
    throw appErrorOf("REGISTRATION_CODE_EXPIRED");
  }
  if (row.usedAt !== null) {
    throw appErrorOf("REGISTRATION_CODE_USED");
  }
  if (row.isExpired) {
    throw appErrorOf("REGISTRATION_CODE_EXPIRED");
  }
  return { codeId: row.id, recipientId: row.recipientId };
}

/**
 * 코드를 "사용됨"으로 바꾸고 등록된 폰을 적습니다. 아직 쓰지 않았고 만료 전일 때만 바뀌는 조건부 업데이트라
 * 같은 코드로 동시에 두 번 교환해도 한 번만 성공합니다. 실패하면 409를 던집니다. 폰 행을 만든 같은 트랜잭션에서 부릅니다.
 */
export async function consumeRecipientRegistrationCode(tx: DbExecutor, codeId: string, recipientDeviceId: string): Promise<void> {
  const updated = await tx
    .update(recipientRegistrationCodes)
    .set({ usedAt: sql`now()`, recipientDeviceId })
    .where(and(eq(recipientRegistrationCodes.id, codeId), isNull(recipientRegistrationCodes.usedAt), sql`${recipientRegistrationCodes.expiresAt} > now()`))
    .returning({ id: recipientRegistrationCodes.id });
  if (updated.length > 0) {
    return;
  }
  const [row] = await tx.select({ usedAt: recipientRegistrationCodes.usedAt }).from(recipientRegistrationCodes).where(eq(recipientRegistrationCodes.id, codeId)).limit(1);
  throw appErrorOf(row?.usedAt ? "REGISTRATION_CODE_USED" : "REGISTRATION_CODE_EXPIRED");
}

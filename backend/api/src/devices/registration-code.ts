import { createHash, randomBytes } from "node:crypto";
import type { CameraLocation, DeviceRegistrationCodeStatus } from "@ai-care/contracts";
import { appErrorOf } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, eq, isNull, sql } from "drizzle-orm";

// 기기 등록 코드(QR)의 생성·해시·검증 (명세 02 F-DEV-01·02, 07장 4-3, 이슈 #94).
// - 코드는 무작위 256비트(base64url 43자)이고 QR로만 전달합니다. DB(`device_registration_codes.code_hash`)에는 SHA-256 해시만 둡니다.
//   값 자체가 무작위 256비트라 salt 없는 SHA-256으로 충분합니다(갱신 토큰과 같은 방식). 원문은 저장하지 않고 로그·감사 로그에도 남기지 않습니다.
// - 만료와 사용 여부는 DB 시각(`now()`)으로 잽니다. 기기 시각과 서버 프로세스 시각을 믿지 않습니다.
// - 검증 함수(`verifyDeviceRegistrationCode`)와 사용 처리(`consumeDeviceRegistrationCode`)는 교환 API `POST /devices`(#96)가 부릅니다.

const { deviceRegistrationCodes, recipients } = schema;

const CODE_BYTES = 32;

/** 새 등록 코드(무작위 256비트, base64url 43자) */
export function generateDeviceRegistrationCode(): string {
  return randomBytes(CODE_BYTES).toString("base64url");
}

/** DB에 두는 값 */
export function hashDeviceRegistrationCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

/**
 * 코드의 상태. 쓴 코드는 만료 시각이 지나도 `USED`입니다(재사용을 만료보다 먼저 알립니다).
 * `expiresAt`과 같은 시각이면 만료입니다.
 */
export function registrationCodeStatusOf(code: { usedAt: Date | null; expiresAt: Date }, now: Date): DeviceRegistrationCodeStatus {
  if (code.usedAt !== null) {
    return "USED";
  }
  return code.expiresAt.getTime() <= now.getTime() ? "EXPIRED" : "PENDING";
}

/** 검증을 통과한 코드. 교환 API가 이 대상자와 위치 라벨로 기기를 만듭니다. */
export interface VerifiedRegistrationCode {
  codeId: string;
  recipientId: string;
  location: CameraLocation;
  label: string;
  expiresAt: Date;
}

/**
 * 등록 코드를 검증합니다. 통과하면 코드가 묶인 대상자와 위치 라벨을 돌려줍니다.
 * - 쓴 코드: 409 `REGISTRATION_CODE_USED`
 * - 만료된 코드: 409 `REGISTRATION_CODE_EXPIRED`
 * - 없는 코드, 대상자가 지워진 코드: 409 `REGISTRATION_CODE_EXPIRED`. 코드가 있는지 없는지를 구분해 알려 주지 않습니다
 *   (명세에 없는 `[제안]`. #96에서 바꿀 수 있습니다).
 * 코드 원문은 오류의 `details`에 넣지 않습니다.
 */
export async function verifyDeviceRegistrationCode(db: DbExecutor, code: string): Promise<VerifiedRegistrationCode> {
  const [row] = await db
    .select({
      id: deviceRegistrationCodes.id,
      recipientId: deviceRegistrationCodes.recipientId,
      location: deviceRegistrationCodes.location,
      label: deviceRegistrationCodes.label,
      expiresAt: deviceRegistrationCodes.expiresAt,
      usedAt: deviceRegistrationCodes.usedAt,
      now: sql<Date | string>`now()`,
    })
    .from(deviceRegistrationCodes)
    .innerJoin(recipients, and(eq(recipients.id, deviceRegistrationCodes.recipientId), isNull(recipients.deletedAt)))
    .where(eq(deviceRegistrationCodes.codeHash, hashDeviceRegistrationCode(code)))
    .limit(1);
  if (!row) {
    throw appErrorOf("REGISTRATION_CODE_EXPIRED");
  }
  const status = registrationCodeStatusOf(row, new Date(row.now));
  if (status === "USED") {
    throw appErrorOf("REGISTRATION_CODE_USED");
  }
  if (status === "EXPIRED") {
    throw appErrorOf("REGISTRATION_CODE_EXPIRED");
  }
  return { codeId: row.id, recipientId: row.recipientId, location: row.location, label: row.label, expiresAt: row.expiresAt };
}

/**
 * 코드를 "사용됨"으로 바꾸고 등록된 기기를 적습니다. 아직 쓰지 않았고 만료 전일 때만 바뀌는 조건부 업데이트라,
 * 같은 코드로 동시에 두 번 교환해도 한 번만 성공합니다. 실패하면 409(`REGISTRATION_CODE_USED` 또는 `REGISTRATION_CODE_EXPIRED`)를 던집니다.
 * 교환 API(#96)는 기기 행을 만든 같은 트랜잭션에서 부릅니다(던지면 기기 행도 되돌아갑니다).
 */
export async function consumeDeviceRegistrationCode(tx: DbExecutor, codeId: string, deviceId: string): Promise<void> {
  const updated = await tx
    .update(deviceRegistrationCodes)
    .set({ usedAt: sql`now()`, deviceId })
    .where(and(eq(deviceRegistrationCodes.id, codeId), isNull(deviceRegistrationCodes.usedAt), sql`${deviceRegistrationCodes.expiresAt} > now()`))
    .returning({ id: deviceRegistrationCodes.id });
  if (updated.length > 0) {
    return;
  }
  const [row] = await tx
    .select({ usedAt: deviceRegistrationCodes.usedAt })
    .from(deviceRegistrationCodes)
    .where(eq(deviceRegistrationCodes.id, codeId))
    .limit(1);
  throw appErrorOf(row?.usedAt ? "REGISTRATION_CODE_USED" : "REGISTRATION_CODE_EXPIRED");
}

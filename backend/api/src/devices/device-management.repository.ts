import type { CameraLocation } from "@ai-care/contracts";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { and, desc, eq, isNull, sql } from "drizzle-orm";

// 기기 등록 코드·기기 목록·위치 라벨 수정·토큰 폐기가 읽고 쓰는 쿼리 (이슈 #94). 시각은 DB 시각(`now()`)으로 잽니다.
// 응답에 필요한 칸만 고릅니다. 토큰 식별자(`token_id`)와 FCM 토큰(`fcm_token`)은 읽지 않습니다.

const { deviceRegistrationCodes, devices, recipients } = schema;

/** 기기 목록 한 줄에 필요한 `devices` 칸(상태 판정에 쓰는 칸 포함) */
const DEVICE_COLUMNS = {
  id: devices.id,
  recipientId: devices.recipientId,
  location: devices.location,
  label: devices.label,
  status: devices.status,
  createdAt: devices.createdAt,
  /** 커서용. 마이크로초까지 그대로 담은 DB의 글자입니다(JS 시각은 밀리초라, 그것으로 커서를 만들면 쪽 경계에서 줄을 건너뜁니다). */
  createdAtText: sql<string>`${devices.createdAt}::text`,
  revokedAt: devices.revokedAt,
  isDemoModeAllowed: devices.isDemoModeAllowed,
  appVersion: devices.appVersion,
  lastHeartbeatAt: devices.lastHeartbeatAt,
  lastBatteryPct: devices.lastBatteryPct,
  lastIsCharging: devices.lastIsCharging,
  lastTemperatureC: devices.lastTemperatureC,
  lastActualFps: devices.lastActualFps,
  lastMotionAt: devices.lastMotionAt,
  clockSkewSec: devices.clockSkewSec,
  offlineSince: devices.offlineSince,
  authFailedAt: devices.authFailedAt,
  warnings: devices.warnings,
} as const;

const ADMIN_DEVICE_COLUMNS = { ...DEVICE_COLUMNS, recipientCode: recipients.recipientCode, recipientName: recipients.name } as const;

export type DeviceRow = Awaited<ReturnType<typeof findDeviceRow>> & object;
export type AdminDeviceRow = Awaited<ReturnType<typeof listAllDevices>>[number];

/** 커서: 등록 시각(최신순)과 ID. `created_at`이 같은 행은 ID 내림차순으로 잇습니다. `createdAt`은 DB가 준 글자(`created_at::text`) 그대로입니다. */
export interface DeviceCursor {
  createdAt: string;
  id: string;
}

function afterCursor(cursor: DeviceCursor | undefined) {
  return cursor ? sql`(${devices.createdAt}, ${devices.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)` : undefined;
}

/** DB 시각. 온라인 여부와 남은 시간은 이 값으로 잽니다. */
export async function dbNow(db: DbExecutor): Promise<Date> {
  const result = await db.execute<{ now: Date | string }>(sql`SELECT now() AS now`);
  return new Date(result.rows[0]!.now);
}

/** 삭제되지 않은 대상자가 있는지 */
export async function recipientExists(db: DbExecutor, recipientId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: recipients.id })
    .from(recipients)
    .where(and(eq(recipients.id, recipientId), isNull(recipients.deletedAt)))
    .limit(1);
  return row !== undefined;
}

/**
 * 이 관리자가 이 대상자에게 낸 대기 중 코드를 지금 만료시킵니다(쓰지 않았고 아직 유효한 것만). 만료시킨 줄 수를 돌려줍니다.
 * 새 코드를 발급하는 트랜잭션에서 먼저 부릅니다. 화면에 떠 있던 앞의 QR이 사진으로 찍혔더라도 "새로 만들기" 뒤에는 쓸 수 없게 하려는 것입니다.
 */
export async function expirePendingRegistrationCodes(db: DbExecutor, options: { recipientId: string; createdBy: string }): Promise<number> {
  const rows = await db
    .update(deviceRegistrationCodes)
    .set({ expiresAt: sql`now()` })
    .where(
      and(
        eq(deviceRegistrationCodes.recipientId, options.recipientId),
        eq(deviceRegistrationCodes.createdBy, options.createdBy),
        isNull(deviceRegistrationCodes.usedAt),
        sql`${deviceRegistrationCodes.expiresAt} > now()`,
      ),
    )
    .returning({ id: deviceRegistrationCodes.id });
  return rows.length;
}

/** 등록 코드 한 줄을 넣습니다. 만료 시각은 DB 시각에 `ttlMin`분을 더한 값입니다. */
export async function insertRegistrationCode(
  db: DbExecutor,
  values: { recipientId: string; location: CameraLocation; label: string; codeHash: string; createdBy: string; ttlMin: number },
) {
  const [row] = await db
    .insert(deviceRegistrationCodes)
    .values({
      recipientId: values.recipientId,
      location: values.location,
      label: values.label,
      codeHash: values.codeHash,
      createdBy: values.createdBy,
      expiresAt: sql`now() + make_interval(mins => ${values.ttlMin})`,
    })
    .returning({
      id: deviceRegistrationCodes.id,
      location: deviceRegistrationCodes.location,
      label: deviceRegistrationCodes.label,
      expiresAt: deviceRegistrationCodes.expiresAt,
      createdAt: deviceRegistrationCodes.createdAt,
    });
  return row!;
}

/** 등록 코드와, 이 코드로 등록된 기기(있으면). 코드 해시는 읽지 않습니다. */
export async function findRegistrationCode(db: DbExecutor, codeId: string) {
  const [row] = await db
    .select({
      id: deviceRegistrationCodes.id,
      recipientId: deviceRegistrationCodes.recipientId,
      expiresAt: deviceRegistrationCodes.expiresAt,
      usedAt: deviceRegistrationCodes.usedAt,
      deviceId: devices.id,
      deviceLocation: devices.location,
      deviceLabel: devices.label,
      now: sql<Date | string>`now()`,
    })
    .from(deviceRegistrationCodes)
    .leftJoin(devices, eq(devices.id, deviceRegistrationCodes.deviceId))
    .where(eq(deviceRegistrationCodes.id, codeId))
    .limit(1);
  return row ?? null;
}

/** 대상자 한 명의 기기(등록 최신순). `limit + 1`개를 읽어 다음 쪽이 있는지 알립니다. */
export async function listRecipientDevices(db: DbExecutor, options: { recipientId: string; cursor?: DeviceCursor; limit: number }) {
  return db
    .select(DEVICE_COLUMNS)
    .from(devices)
    .where(and(eq(devices.recipientId, options.recipientId), afterCursor(options.cursor)))
    .orderBy(desc(devices.createdAt), desc(devices.id))
    .limit(options.limit + 1);
}

/** 전체 기기(등록 최신순)와 대상자 번호·이름. 삭제된 대상자의 기기는 빼고, 주소·전화번호는 읽지 않습니다. */
export async function listAllDevices(db: DbExecutor, options: { cursor?: DeviceCursor; limit: number }) {
  return db
    .select(ADMIN_DEVICE_COLUMNS)
    .from(devices)
    .innerJoin(recipients, and(eq(recipients.id, devices.recipientId), isNull(recipients.deletedAt)))
    .where(afterCursor(options.cursor))
    .orderBy(desc(devices.createdAt), desc(devices.id))
    .limit(options.limit + 1);
}

export async function findDeviceRow(db: DbExecutor, deviceId: string) {
  const [row] = await db.select(DEVICE_COLUMNS).from(devices).where(eq(devices.id, deviceId)).limit(1);
  return row ?? null;
}

/** 위치 라벨·표시 이름을 고칩니다. `ACTIVE`인 기기만 고칩니다. 없는 기기이거나 폐기한 기기면 `null`입니다. */
export async function updateDeviceLabels(db: DbExecutor, deviceId: string, set: { location?: CameraLocation; label?: string; isDemoModeAllowed?: boolean }) {
  const [row] = await db
    .update(devices)
    .set(set)
    .where(and(eq(devices.id, deviceId), eq(devices.status, "ACTIVE")))
    .returning(DEVICE_COLUMNS);
  return row ?? null;
}

/**
 * 기기 토큰을 폐기합니다. `ACTIVE`일 때만 `REVOKED`로 바꾸는 조건부 업데이트입니다(상태 변경 규칙).
 * 바뀐 행이 없으면 `null`입니다(없는 기기이거나 이미 폐기됨).
 */
export async function revokeDevice(db: DbExecutor, deviceId: string): Promise<{ id: string; recipientId: string; revokedAt: Date } | null> {
  const [row] = await db
    .update(devices)
    .set({ status: "REVOKED", revokedAt: sql`now()` })
    .where(and(eq(devices.id, deviceId), eq(devices.status, "ACTIVE")))
    .returning({ id: devices.id, recipientId: devices.recipientId, revokedAt: devices.revokedAt });
  return row ? { id: row.id, recipientId: row.recipientId, revokedAt: row.revokedAt as Date } : null;
}

/**
 * 등록 코드 교환(#96)으로 기기 행을 만듭니다. 상태는 `ACTIVE`이고, 토큰은 저장하지 않고 식별자(`token_id`)만 둡니다.
 * FCM 토큰은 `CHECK_STATE`를 보낼 곳이라 저장하지만 어느 응답·로그에도 싣지 않습니다.
 */
export async function insertRegisteredDevice(
  db: DbExecutor,
  values: { recipientId: string; location: CameraLocation; label: string; tokenId: string; appVersion: string; fcmToken: string | null },
): Promise<{ id: string; location: CameraLocation; label: string; createdAt: Date }> {
  const [row] = await db
    .insert(devices)
    .values({ ...values, status: "ACTIVE" })
    .returning({ id: devices.id, location: devices.location, label: devices.label, createdAt: devices.createdAt });
  if (!row) {
    throw new Error("기기 행을 만들지 못했습니다.");
  }
  return row;
}

/** 등록 응답에 한 번 싣는 대상자 이름과 읍·면·동까지의 주소. 상세 주소(`address_detail_enc`)는 읽지 않습니다. */
export async function findRecipientForRegistration(db: DbExecutor, recipientId: string): Promise<{ name: string; addressRegion: string } | null> {
  const [row] = await db
    .select({ name: recipients.name, addressRegion: recipients.addressRegion })
    .from(recipients)
    .where(and(eq(recipients.id, recipientId), isNull(recipients.deletedAt)))
    .limit(1);
  return row ?? null;
}

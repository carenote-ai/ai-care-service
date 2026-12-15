import { sanitizeDetail, type DetectionConfig, type Logger, type SendOpsAlert } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import type { DbExecutor } from "@ai-care/shared/queue";
import { eq, sql } from "drizzle-orm";

const { devices } = schema;

// 기기 보안 이벤트(감사 로그에서 주체가 기기이고 `detail.securityEvent`가 참인 줄)의 공통 칸과 몰림 알림
// (명세 02 F-OPS-05 "기기 보안 이벤트의 버전 칸과 몰림 알림", 03 F-NTF-05, 부록 B 331번, 이슈 #406).
// 보안 확인 12/9(#308 S6 나). 칸·알림 종류·설정 키 이름은 [제안]입니다.

/** 보안 이벤트 `detail`에 함께 넣는 버전 값. 찾지 못하면 null입니다. 값만 넣고 개인정보는 없습니다. */
export interface SecurityEventVersions {
  appVersion: string | null;
  configVersion: string | null;
}

const VERSION_TEXT = /^[0-9A-Za-z._:+-]{1,64}$/;

/**
 * 감사 로그 `detail`에 넣을 버전 값. 두 값은 기기가 보낸 문자열이라(앱 버전은 heartbeat, 설정 버전은 기록의 `configVersion`)
 * 버전 모양(영문·숫자·`._:+-`, 64자까지)이 아니거나 감사 로그의 개인정보 검사(전화번호 모양)에 걸리면 null로 둡니다.
 * 걸린 값을 그대로 넣으면 감사 로그 저장이 실패해 낙상 사건 저장까지 막히기 때문입니다.
 */
export function versionForAudit(value: string | null | undefined): string | null {
  if (typeof value !== "string" || !VERSION_TEXT.test(value)) {
    return null;
  }
  try {
    sanitizeDetail({ value });
    return value;
  } catch {
    return null;
  }
}

/** 그 기기의 앱 버전(`devices.app_version`). 기기 행이 없거나 버전 모양이 아니면 null */
export async function findDeviceAppVersion(db: DbExecutor, deviceId: string): Promise<string | null> {
  const [row] = await db.select({ appVersion: devices.appVersion }).from(devices).where(eq(devices.id, deviceId)).limit(1);
  return versionForAudit(row?.appVersion);
}

/**
 * 최근 `windowMin`분 안에 그 기기가 주체인 보안 이벤트 줄 수와 지금 창 번호.
 * 창 번호는 DB 시각을 분으로 센 값을 `windowMin`으로 나눈 몫입니다. 운영 알림의 구분 값으로 써서 같은 기기에 창마다 한 번만 갑니다.
 */
export async function countRecentSecurityEvents(db: DbExecutor, deviceId: string, windowMin: number): Promise<{ count: number; window: string }> {
  const result = await db.execute<{ n: string | number; w: string | number }>(sql`
    SELECT
      (SELECT count(*) FROM audit_logs
        WHERE actor_type = 'DEVICE' AND actor_id = ${deviceId}
          AND detail->>'securityEvent' = 'true'
          AND occurred_at > now() - make_interval(mins => ${windowMin})) AS n,
      floor(extract(epoch FROM now()) / (60 * ${windowMin}::int))::bigint AS w`);
  const row = result.rows[0];
  return { count: Number(row?.n ?? 0), window: String(row?.w ?? "0") };
}

export interface SecurityEventBurstDeps {
  db: DbExecutor;
  config: Pick<DetectionConfig, "security">;
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
}

/**
 * 보안 이벤트를 남긴 뒤(커밋한 뒤) 부릅니다. 같은 기기의 최근 건수가 `security.device_event_burst_count` 이상이면
 * 운영 알림 `DEVICE_SECURITY_EVENT_BURST`를 보냅니다. 내용은 기기 번호와 사유 `SECURITY_EVENTS_{건수}`뿐입니다.
 * 세기·보내기에 실패해도 던지지 않습니다. 보안 이벤트를 남긴 요청의 응답과 처리는 바꾸지 않습니다.
 */
export function createSecurityEventBurstCheck(deps: SecurityEventBurstDeps) {
  return async function checkSecurityEventBurst(deviceId: string, traceId: string): Promise<void> {
    const { device_event_burst_window_min: windowMin, device_event_burst_count: threshold } = deps.config.security;
    try {
      const { count, window } = await countRecentSecurityEvents(deps.db, deviceId, windowMin);
      if (count < threshold) {
        return;
      }
      await deps.sendOpsAlert({
        kind: "DEVICE_SECURITY_EVENT_BURST",
        subjectId: deviceId,
        reason: `SECURITY_EVENTS_${count}`,
        discriminator: `W${window}`,
        traceId,
      });
    } catch (error) {
      deps.logger.error("기기 보안 이벤트 몰림을 세지 못함", { traceId, deviceId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  };
}

export type CheckSecurityEventBurst = ReturnType<typeof createSecurityEventBurstCheck>;

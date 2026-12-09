import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/index.js";
import type { AuditFallbackInfo } from "./fallback.js";

// 비상 기록이 생기면 Discord 운영 채널로 사건 번호만 알립니다. (명세 02 F-OPS-05, 03 F-NTF-05, 이슈 #81 할 일 5번)
// 비상 기록 규칙은 보안 확인 12/9(#308 S12)입니다(회의1202 30번). 알림 간격은 설정 `audit.fallback_alert_interval_min`입니다.
//
// "같은 장애 동안 10분에 한 번"은 운영 알림 함수의 중복 방지 키로 맞춥니다(PR #229 확인이 필요한 점 9번).
// 부르는 쪽이 시간 구간을 `discriminator`로 넘기면, 같은 사건·종류·구간의 알림은 먼저 기록한 곳만 보냅니다.
// - 구간은 시계를 간격으로 나눈 고정 구간입니다(UTC 기준 간격의 배수). 구간 경계를 걸치면 간격보다 짧게 두 번 갈 수 있습니다.
// - 키에 사건 번호가 들어가므로 "한 번"은 사건마다입니다. 사건이 다르면 번호가 달라 각각 알립니다.
// - 알림 내용은 종류, 사건 번호, 사유 코드뿐입니다. 이름·주소·전화번호와 누가 무엇을 봤는지는 싣지 않습니다.

export interface FallbackOpsAlertOptions {
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
  /** 같은 장애 동안 다시 보내지 않는 시간(분). 설정 `audit.fallback_alert_interval_min`. 기본값 없음 */
  intervalMin: number;
  now?: () => Date;
}

/**
 * `withEmergencyAudit`의 `onFallback`에 넘기는 함수를 만듭니다.
 * 운영 알림 함수가 던지거나 오래 걸려도 이 함수는 던지지 않습니다(부르는 쪽이 기다리지도 않습니다).
 */
export function createFallbackOpsAlert(options: FallbackOpsAlertOptions): (info: AuditFallbackInfo) => Promise<void> {
  const { sendOpsAlert, logger, intervalMin } = options;
  if (!Number.isInteger(intervalMin) || intervalMin <= 0) {
    throw new Error("intervalMin: 0보다 큰 정수여야 합니다");
  }
  const intervalMs = intervalMin * 60_000;
  const now = options.now ?? (() => new Date());

  return async function alertFallback(info) {
    const window = Math.floor(now().getTime() / intervalMs);
    try {
      await sendOpsAlert({
        kind: "AUDIT_EMERGENCY_RECORD",
        subjectId: info.targetId,
        reason: info.outcome === "TIMEOUT" ? "AUDIT_SAVE_TIMEOUT" : "AUDIT_SAVE_FAILED",
        discriminator: `W${window}`,
        traceId: info.traceId,
      });
    } catch {
      // 오류 문구는 옮기지 않습니다. 비상 기록 줄은 이미 남았고, 호출한 쪽의 결과는 바뀌지 않습니다.
      logger.warn("비상 기록 운영 알림을 보내지 못함", { traceId: info.traceId ?? undefined, eventId: info.eventId });
    }
  };
}

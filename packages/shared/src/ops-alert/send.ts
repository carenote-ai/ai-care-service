import type { DetectionConfig } from "../config/index.js";
import type { LogFields, Logger } from "../logger.js";
import { checkSubject, opsAlertDedupeKey, opsAlertInputSchema, OPS_ALERT_CATALOG, renderOpsAlert, type OpsAlertInput, type ParsedOpsAlert } from "./catalog.js";
import type { OpsAlertDedupe } from "./dedupe.js";
import type { OpsAlertTransport } from "./transport.js";

// 운영 알림을 보내는 함수. 서버 전체에서 이 함수 하나만 씁니다(새로 만들지 않습니다). (이슈 #80, 명세 F-NTF-05)
// - 같은 중복 방지 키는 먼저 기록한 곳만 보냅니다.
// - 보내기에 실패해도 던지지 않습니다. 설정한 횟수만큼 다시 보낸 뒤 로그에 남기고 돌아와, 체인과 보고서 처리가 이어집니다.

export type OpsAlertResult =
  | { status: "SENT"; attempts: number }
  | { status: "DUPLICATE" }
  | { status: "FAILED"; attempts: number; reason: string }
  | { status: "INVALID" };

export type SendOpsAlert = (input: OpsAlertInput) => Promise<OpsAlertResult>;

export interface OpsAlertPolicy {
  /** 처음 포함해 보내 보는 횟수 (`alert.send_retry_count`) */
  attempts: number;
  /** 시도 사이의 대기(초) (`alert.send_retry_delays_sec`). 길이는 `attempts - 1` */
  delaysSec: readonly number[];
  /** 한 번 부르는 제한시간(초) */
  timeoutSec: number;
}

/**
 * 숫자는 설정 파일에서만 읽습니다. 운영 알림 전용 키가 없어, 발송·모의 119 재시도 키와 모의 119 호출 제한시간 키를 같이 씁니다.
 * (전용 키가 필요한지는 PR 본문 "확인이 필요한 점")
 */
export function opsAlertPolicyFromConfig(config: Pick<DetectionConfig, "alert">): OpsAlertPolicy {
  return {
    attempts: config.alert.send_retry_count,
    delaysSec: config.alert.send_retry_delays_sec,
    timeoutSec: config.alert.mock119_timeout_sec,
  };
}

export interface OpsAlerterOptions {
  transport: OpsAlertTransport;
  dedupe: OpsAlertDedupe;
  logger: Logger;
  policy: OpsAlertPolicy;
  /** 시험에서 기다리지 않으려고 바꿉니다. */
  sleep?: (ms: number) => Promise<void>;
}

function logFieldsOf(alert: ParsedOpsAlert): LogFields {
  const fields: LogFields = { kind: alert.kind, stage: alert.stage ?? null };
  if (alert.messageType) fields.messageType = alert.messageType;
  if (alert.traceId) fields.traceId = alert.traceId;
  if (alert.subjectId) {
    if (OPS_ALERT_CATALOG[alert.kind].subject === "INCIDENT") fields.incidentId = alert.subjectId;
    else fields.subjectId = alert.subjectId;
  }
  return fields;
}

export function createOpsAlerter(options: OpsAlerterOptions): SendOpsAlert {
  const { transport, dedupe, logger, policy } = options;
  if (!Number.isInteger(policy.attempts) || policy.attempts < 1 || policy.delaysSec.length !== policy.attempts - 1) {
    throw new Error("policy: 간격 수는 시도 횟수보다 하나 적어야 합니다");
  }
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  return async function sendOpsAlert(input) {
    const parsed = opsAlertInputSchema.safeParse(input);
    if (!parsed.success) {
      // 틀린 입력의 값은 개인정보일 수 있어 남기지 않고, 어느 항목인지만 남깁니다.
      const fields = [...new Set(parsed.error.issues.flatMap((issue) => issue.path.map(String)))];
      logger.error("운영 알림 입력이 형식에 맞지 않아 보내지 않음", { fields });
      return { status: "INVALID" };
    }
    const alert = parsed.data;
    const subjectProblem = checkSubject(alert);
    if (subjectProblem !== null) {
      logger.error("운영 알림 입력이 형식에 맞지 않아 보내지 않음", { kind: alert.kind, problem: subjectProblem });
      return { status: "INVALID" };
    }
    const fields = logFieldsOf(alert);

    try {
      const first = await dedupe.claim(opsAlertDedupeKey(alert));
      if (!first) {
        logger.debug("같은 운영 알림을 이미 보내 건너뜀", fields);
        return { status: "DUPLICATE" };
      }
    } catch {
      // 장애 알림이 저장소 장애 때문에 사라지는 것보다, 드물게 두 번 가는 쪽이 낫습니다. (오류 문구는 옮기지 않음)
      logger.warn("중복 방지 저장소를 쓸 수 없어 중복 확인 없이 보냄", fields);
    }

    const content = renderOpsAlert(alert);
    let lastReason = "UNKNOWN";
    for (let attempt = 1; attempt <= policy.attempts; attempt += 1) {
      let result;
      try {
        result = await transport.send(content);
      } catch {
        result = { ok: false as const, retryable: true, reason: "TRANSPORT_ERROR" };
      }
      if (result.ok) {
        logger.info("운영 알림 발송", { ...fields, attempts: attempt });
        return { status: "SENT", attempts: attempt };
      }
      lastReason = result.reason;
      if (!result.retryable || attempt === policy.attempts) {
        logger.error("운영 알림 발송 실패", { ...fields, attempts: attempt, failure: result.reason });
        return { status: "FAILED", attempts: attempt, reason: result.reason };
      }
      logger.warn("운영 알림 발송에 실패해 다시 보냄", { ...fields, attempt, failure: result.reason });
      await sleep((policy.delaysSec[attempt - 1] ?? 0) * 1000);
    }
    // 반복문은 위에서 모두 돌려주고 끝나므로 여기에 오지 않습니다(타입 만족용).
    return { status: "FAILED", attempts: policy.attempts, reason: lastReason };
  };
}

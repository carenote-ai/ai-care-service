import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { emergencyAuditPolicyFromConfig } from "../audit/fallback.js";
import type { AuditFallbackInfo } from "../audit/fallback.js";
import { createAuditLog } from "../audit/log.js";
import type { DetectionConfig } from "../config/schema.js";
import { createFieldCipher, type CipherService } from "../crypto/field-cipher.js";
import { createAuditStore } from "../db/audit-store.js";
import type * as schema from "../db/schema/index.js";
import type { EscalateTo119OnScheduleFailure } from "../escalation/schedule-failure.js";
import type { Logger } from "../logger.js";
import type { SendOpsAlert } from "../ops-alert/send.js";
import type { NotifyIncidentUpdated } from "../realtime/incident-updated.js";
import { ADMIN_WEB_BASE_URL_ENV } from "./message.js";
import { createEmergencyCall, emergencyCallPolicyFromConfig, type EmergencyCall, type EmergencyCallGate } from "./report.js";
import { createMock119TransportFromEnv } from "./webhook.js";

// 119 접수 공통 함수를 api·긴급 워커·DLQ 처리기가 같은 방식으로 켜는 도구 (이슈 #104).
// 접속 값은 환경변수로만 받습니다: `MOCK_119_PROVIDER`·`DISCORD_119_WEBHOOK_URL`(웹훅, 값은 비밀), `ADMIN_WEB_BASE_URL`(`AD-061` 링크), `FIELD_ENCRYPTION_LOCAL_KEY`(로컬 암호화 키).

/** 로컬·시험용 `_enc` 암호화 키(32바이트 base64). 운영 KMS 연결은 아직 없어 운영(`NODE_ENV=production`)에서는 켜지 않습니다(api와 같은 조건). */
const FIELD_KEY_ENV = "FIELD_ENCRYPTION_LOCAL_KEY";

export interface EmergencyCallFromEnvOptions {
  /** 이 프로그램의 이름. 암호화 권한(`purpose`별 허용 프로그램)이 이 값으로 정해집니다. */
  service: CipherService;
  env?: NodeJS.ProcessEnv;
  config: Pick<DetectionConfig, "alert" | "audit">;
  logger: Logger;
  db: Pick<NodePgDatabase<typeof schema>, "insert">;
  sendOpsAlert: SendOpsAlert;
  notifyIncidentUpdated?: NotifyIncidentUpdated;
  onAuditFallback?: (info: AuditFallbackInfo) => void | Promise<void>;
  /** 1단계(상한 확인) 자리(#105) */
  gate?: EmergencyCallGate;
}

/**
 * 환경변수로 119 접수 공통 함수를 만듭니다. 암호화 키나 `ADMIN_WEB_BASE_URL`이 없거나 틀리면 만들지 않고(null) 키 이름만 로그에 남깁니다.
 * 이때 119 접수는 동작하지 않으므로 해당 키를 주입해야 합니다. 웹훅 설정이 틀리면(주소 형식 등) 켜지지 않도록 던집니다.
 */
export function createEmergencyCallFromEnv(options: EmergencyCallFromEnvOptions): EmergencyCall | null {
  const env = options.env ?? process.env;
  const { logger } = options;
  const keyText = env[FIELD_KEY_ENV];
  const key = keyText ? Buffer.from(keyText, "base64") : null;
  if (key?.length !== 32 || env.NODE_ENV === "production") {
    logger.warn("`_enc` 암호화 키가 없거나 맞지 않아 119 접수 함수를 켜지 않음", { key: FIELD_KEY_ENV });
    return null;
  }
  const adminWebBaseUrl = env[ADMIN_WEB_BASE_URL_ENV];
  if (!adminWebBaseUrl) {
    logger.warn("관리자 웹 기본 주소가 없어 119 접수 함수를 켜지 않음", { key: ADMIN_WEB_BASE_URL_ENV });
    return null;
  }
  const policy = emergencyCallPolicyFromConfig(options.config);
  return createEmergencyCall({
    policy,
    transport: createMock119TransportFromEnv(env, { logger, policy }),
    cipher: createFieldCipher({ kind: "local", service: options.service, key }),
    audit: createAuditLog({ store: createAuditStore(options.db) }),
    auditTimeoutMs: emergencyAuditPolicyFromConfig(options.config).timeoutMs,
    sendOpsAlert: options.sendOpsAlert,
    logger,
    adminWebBaseUrl,
    ...(options.notifyIncidentUpdated ? { notifyIncidentUpdated: options.notifyIncidentUpdated } : {}),
    ...(options.onAuditFallback ? { onAuditFallback: options.onAuditFallback } : {}),
    ...(options.gate ? { gate: options.gate } : {}),
  });
}

/**
 * 아웃박스 발행 실패 넘김(`createTimerScheduleFailureHook`)은 아웃박스를 만들 때 넘기고, 119 접수 함수는 그 아웃박스·DB가 생긴 뒤에 만들 수 있어
 * 순서가 엇갈립니다. 이 자리에 먼저 꽂아 두고 나중에 `set`으로 채웁니다.
 * 2단계 타이머 예약이 계속 실패하면 119로 넘기며, 접수 사유는 명세에 정해진 것이 없어 `NO_RESPONSE`로 둡니다(PR 본문 "확인이 필요한 점").
 */
export function createLazyEmergencyEscalation(logger: Logger): { escalateTo119: EscalateTo119OnScheduleFailure; set(emergency: EmergencyCall | null): void } {
  let current: EmergencyCall | null = null;
  return {
    set(emergency) {
      current = emergency;
    },
    async escalateTo119(outbox, incident) {
      if (!current) {
        logger.error("2단계 타이머 예약이 계속 실패했지만 119 접수 함수가 켜져 있지 않아 마감 시각과 주기 점검에 맡김", { incidentId: incident.id });
        return { kind: "NO_CHANGE" };
      }
      return current.report(outbox, { incidentId: incident.id, trigger: "NO_RESPONSE" });
    },
  };
}

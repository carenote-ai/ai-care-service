import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { emergencyAuditPolicyFromConfig } from "../audit/fallback.js";
import type { AuditFallbackInfo } from "../audit/fallback.js";
import { createAuditLog } from "../audit/log.js";
import type { DetectionConfig } from "../config/schema.js";
import { probeFieldCipher } from "../crypto/field-cipher-probe.js";
import { createFieldCipherFromEnv, type CipherService, type FieldCipherFromEnv, type KmsLike } from "../crypto/field-cipher.js";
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
// 접속 값은 환경변수로만 받습니다: `MOCK_119_PROVIDER`·`DISCORD_119_WEBHOOK_URL`(웹훅, 값은 비밀), `ADMIN_WEB_BASE_URL`(`AD-061` 링크),
// `FIELD_ENCRYPTION_KMS_KEY_ID`(운영 KMS 키) 또는 `FIELD_ENCRYPTION_LOCAL_KEY`(로컬 암호화 키). 암호화 방식은 api와 같은 공통 함수(`createFieldCipherFromEnv`)로 고릅니다(#358).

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
  /** KMS 클라이언트를 만드는 함수. 기본은 `awsKms`이고 시험에서는 가짜를 넣습니다. */
  createKms?: (region?: string) => KmsLike;
  /**
   * 이미 만든 암호화(`createFieldCipherFromEnv` 결과). 넘기면 새로 만들지 않고(KMS 클라이언트 한 번만), 시작 점검도 부르는 쪽이 합니다.
   * 넘기지 않으면 여기서 만들고, KMS 방식이면 시작 점검(`probeFieldCipher`)을 기다리지 않고 돌립니다.
   */
  fieldCipher?: FieldCipherFromEnv;
}

/**
 * 환경변수로 119 접수 공통 함수를 만듭니다. 암호화 설정(운영은 KMS 키 ID, 로컬은 로컬 키)이나 `ADMIN_WEB_BASE_URL`이 없거나 틀리면 만들지 않고(null) 키 이름만 로그에 남깁니다.
 * 이때 119 접수는 동작하지 않으므로 해당 키를 주입해야 합니다. 웹훅 설정이 틀리면(주소 형식 등) 켜지지 않도록 던집니다.
 */
export function createEmergencyCallFromEnv(options: EmergencyCallFromEnvOptions): EmergencyCall | null {
  const env = options.env ?? process.env;
  const { logger } = options;
  const fieldCipher = options.fieldCipher ?? createFieldCipherFromEnv(options.service, { env, ...(options.createKms ? { createKms: options.createKms } : {}) });
  if (!options.fieldCipher) {
    void probeFieldCipher({ service: options.service, fieldCipher, logger, sendOpsAlert: options.sendOpsAlert });
  }
  if (!fieldCipher.ok) {
    logger.warn("`_enc` 암호화 키가 없거나 맞지 않아 119 접수 함수를 켜지 않음", { key: fieldCipher.missingKey });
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
    cipher: fieldCipher.cipher,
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

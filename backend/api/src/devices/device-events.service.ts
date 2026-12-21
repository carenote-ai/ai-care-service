import { createHash, randomUUID } from "node:crypto";
import {
  DeviceEvent,
  idempotencyKey,
  LANDMARK_MODEL,
  SKELETON_SCHEMA_VERSION_WITHOUT_Z,
  type FallDetectedEvent,
  type LyingDetectedEvent,
  type IncidentStatus,
  type MockFallScenario,
} from "@ai-care/contracts";
import {
  appErrorOf,
  createAuditLog,
  validationFailed,
  withSpan,
  type AuditEntryInput,
  type DetectionConfig,
  type Logger,
  type OpsAlertInput,
  type SendOpsAlert,
} from "@ai-care/shared";
import { createAuditStore, schema } from "@ai-care/shared/db";
import {
  insertWithDisplayNo,
  lockRecipientIncidents,
  recordIncidentEvent,
  renderIncidentNotification,
  requestIncidentNotification,
} from "@ai-care/shared/incident";
import {
  absenceOpsAlert,
  applyFirstStepAbsence,
  beginRecheck,
  noRecipientPhones,
  readTimerDueAt,
  requestFirstStep,
  requestSelfChecks,
  scheduleReadTimer,
  type FirstStepOutcome,
  type RecipientPhoneDirectory,
} from "@ai-care/shared/escalation";
import { createEnvelope, type Outbox, type OutboxContext } from "@ai-care/shared/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { z } from "zod";
import type { IncidentRealtimeHooks } from "../realtime/hooks.js";
import type { DeviceTokenVerifier } from "./device-token.js";
import * as repo from "./device-events.repository.js";
import { createActivityBatchService, type ActivityBatchResult } from "./activity-batch.service.js";
import { createHeartbeatService } from "./heartbeat.service.js";
import { createShadowFallRecordService, type ShadowFallRecordResult } from "./shadow-fall-record.service.js";
import { classifyLateness, verifyFallEvent, type AsyncFallConfigResolver, type FallConfigResolver, type FallVerification, type Lateness } from "./fall-verification.js";
import { createSecurityEventBurstCheck, findDeviceAppVersion, versionForAudit, type SecurityEventVersions } from "./security-events.js";

// 감지 이벤트 서버 검증과 사건 생성·병합 (명세 03 F-DET-03, F-INC-01, 이슈 #100).
// 검사 순서: 기기 토큰·기기 ACTIVE(401) → 대상자 ACTIVE(409) → 형식(400) → 24시간(409 EVENT_TOO_OLD)
// → 10분(늦게 도착한 기록) → 같은 이벤트 ID(처음 응답) → 서버 최종 확인(MISMATCH 표시) → 사건 생성·병합(한 트랜잭션).

type FallEvent = z.infer<typeof FallDetectedEvent>;
type LyingEvent = z.infer<typeof LyingDetectedEvent>;

export interface DeviceEventsDeps {
  db: NodePgDatabase<typeof schema>;
  /** 사건·알림·아웃박스를 한 트랜잭션으로 저장하고 커밋 직후 발행합니다(#85). */
  outbox: Outbox;
  config: DetectionConfig;
  /**
   * 이벤트의 설정 버전 값. 서버는 지금·직전 버전을 먼저 보고, 없으면 DB 보관의 어느 버전이든 찾습니다(`activateDetectionConfig`, #95·#673).
   * 시험은 `currentFallConfigResolver`를 씁니다.
   */
  resolveFallConfig: FallConfigResolver | AsyncFallConfigResolver;
  /**
   * 서버 현재 설정 버전(감지 설정 응답의 `configVersion`). `MISMATCH`이고 기록의 버전이 이와 다르면 사유 `CONFIG_STALE`을 더합니다(#406, 부록 B 337번).
   * 서버는 요청 때의 지금 버전(`configVersions.currentVersion()`, 저장된 민감도 묶음을 덮은 값, #673)을 넘깁니다.
   * 없거나 읽지 못하면 `CONFIG_STALE`을 더하지 않습니다(낙상 접수는 막지 않음).
   */
  currentConfigVersion?: () => string | null | Promise<string | null>;
  verifyDeviceToken: DeviceTokenVerifier;
  /** 운영 알림(#80). 기기 번호만 싣습니다. */
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
  /** 커밋 뒤 실시간 알림(#101). 없으면 알리지 않습니다(DB만 도는 시험). */
  realtime?: IncidentRealtimeHooks;
  /**
   * 대상자의 사용 중인 대상자 폰(본인 확인 `SELF_CHECK`, F-INC-12, #170). #169(`recipient_devices`)가 채웁니다.
   * 생략하면 대상자 폰이 없는 것으로 보고 본인 확인을 보내지 않습니다(체인은 그대로).
   */
  recipientPhones?: RecipientPhoneDirectory;
}

/** 커밋된 사건 변경. 트랜잭션 안에서 정하고, 커밋한 뒤에 실시간으로 알립니다. */
interface RealtimeEffect {
  incidentId: string;
  recipientId: string;
  status: IncidentStatus;
  step: 1 | 2 | null;
  isNew: boolean;
  updatedAt: Date;
  /** 늦게 도착한 기록: 커밋한 뒤 감지 기기에 보낼 재확인 요청 번호(#105). 없으면 null */
  recheckRequestId: string | null;
  /** 재확인을 기다리던 늦은 기록 사건이 제때 온 낙상으로 1차를 시작함: 커밋한 뒤 판정 자료의 재확인 표시를 지웁니다(#105). */
  isRecheckEnded?: boolean;
}

export interface AuthenticatedDevice {
  id: string;
  recipientId: string;
  label: string;
  isDemoModeAllowed: boolean;
}

/**
 * `receive()`에 서버 안에서만 넘기는 인자(명세 F-ADM-05 1번, 부록 B 292번). HTTP 요청(`POST /devices/{deviceId}/events`)은 이 인자를 받지 않습니다.
 * `mockFall`이 있으면 새로 만든 사건 행에 각본과 누른 관리자를 같은 트랜잭션에서 함께 저장합니다.
 * 대상자 잠금 안에서 끝나지 않은 사건이 보이면 병합하지 않고 아무것도 쓰지 않은 채 `mockFallRefused`로 돌려줍니다(실제 사건에 서버가 만든 기록이 붙지 않게).
 */
export interface ReceiveOptions {
  mockFall?: { scenario: MockFallScenario; requestedBy: string };
}

export interface FallEventResult {
  /** 처음이면 201, 같은 이벤트 ID를 다시 받으면 200 */
  statusCode: 200 | 201;
  data: { incidentId: string; merged: boolean; incidentMode: boolean };
  /** 모의 낙상만: 잠금 안에서 끝나지 않은 사건을 보고 아무것도 쓰지 않았음. `data.incidentId`는 그 사건입니다. 응답 본문에는 싣지 않습니다. */
  mockFallRefused?: true;
}

/** heartbeat는 받은 것을 기록할 뿐이라 200이고 응답 본문은 없습니다. 서버 시각은 `meta.serverTime`입니다(회의1202 48번). */
export interface HeartbeatResult {
  statusCode: 200;
  data: null;
}

/**
 * 진행 중 사건에 붙은 감지의 구분(F-INC-01 4·5번). 저장은 둘 다 `incident_devices` 한 줄이고(07장 4-4), 이 값은 로그에만 남깁니다.
 * 명세가 둘을 가르는 저장 칸이나 사건 이력 종류를 정하지 않았기 때문입니다(#561 PR "확인이 필요한 점").
 */
export type MergeKind = "MERGED" | "ADDITIONAL_DETECTION";

type RejectReason = "RECIPIENT_NOT_ACTIVE" | "VALIDATION_FAILED" | "EVENT_TOO_OLD";

const CHAIN_ACTIVE = new Set<string>(schema.CHAIN_ACTIVE_STATUSES);

/** 감사 로그 `event_id`. 같은 기기의 같은 기록이면 같은 값이라 다시 보내도 한 줄이고, 기기가 고른 값이 다른 줄과 부딪히지 않습니다. */
function derivedUuid(name: string): string {
  const h = createHash("sha256").update(name).digest("hex");
  const variant = ((parseInt(h[16] as string, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const isFallBody = (body: unknown) => typeof body === "object" && body !== null && (body as { type?: unknown }).type === "FALL_DETECTED";
const isHeartbeatBody = (body: unknown) => typeof body === "object" && body !== null && (body as { type?: unknown }).type === "HEARTBEAT";
const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

const eventIdOf = (body: unknown): string | null => {
  const id = typeof body === "object" && body !== null ? (body as { eventId?: unknown }).eventId : undefined;
  return typeof id === "string" && /^[0-9a-fA-F-]{36}$/.test(id) ? id : null;
};

export function createDeviceEventService(deps: DeviceEventsDeps) {
  const { db, outbox, config, logger } = deps;
  // 보안 이벤트를 남긴 뒤 같은 기기의 몰림을 셉니다(#406). 커밋한 뒤에 부릅니다.
  const checkSecurityEventBurst = createSecurityEventBurstCheck({ db, config, sendOpsAlert: deps.sendOpsAlert, logger });
  // 서버 현재 설정 버전(#406 `CONFIG_STALE`). 읽지 못해도 낙상 접수(P0)는 계속하고, 사유만 더하지 않습니다.
  const currentConfigVersionOrNull = async (traceId: string): Promise<string | null> => {
    if (!deps.currentConfigVersion) return null;
    try {
      return (await deps.currentConfigVersion()) ?? null;
    } catch (error) {
      logger.error("서버 현재 설정 버전을 읽지 못함", { traceId, reason: error instanceof Error ? error.name : "UNKNOWN" });
      return null;
    }
  };
  const heartbeats = createHeartbeatService({ db, config, sendOpsAlert: deps.sendOpsAlert, logger, outbox });
  const activityBatches = createActivityBatchService({ db, config, logger });
  const shadowRecords = createShadowFallRecordService({ db, config, logger });
  const staleMin = config.alert.stale_message_min;
  const secondsAfter = (at: Date, sec: number) => new Date(at.getTime() + sec * 1000);
  /** 진행 중 사건에 붙는 감지: 사건을 만든 시각(`detected_at`)에서 `incident.merge_window_sec` 안이면 병합, 지났으면 추가 감지(F-INC-01 4·5번). */
  const mergeKindOf = (incidentDetectedAt: Date, at: Date): MergeKind =>
    at.getTime() - incidentDetectedAt.getTime() <= config.incident.merge_window_sec * 1000 ? "MERGED" : "ADDITIONAL_DETECTION";

  /** 이 기기의 인증 실패를 적습니다. 실패해도 응답(401)은 바꾸지 않습니다. 기기 번호 형식이 아니면 적지 않습니다. */
  async function markAuthFailure(deviceId: string, traceId: string): Promise<void> {
    if (!UUID_PATTERN.test(deviceId)) {
      return;
    }
    try {
      await repo.markAuthFailed(db, deviceId);
    } catch (error) {
      logger.error("기기 인증 실패를 적지 못함", { traceId, deviceId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  }

  /** 낙상 기록을 받지 않을 때: 기기 경고 `FALL_EVENT_REJECTED`와 운영 알림(기기 번호만). 실패해도 응답은 바꾸지 않습니다. */
  async function rejectFallRecord(deviceId: string, reason: RejectReason, body: unknown, traceId: string): Promise<void> {
    try {
      await repo.setDeviceWarning(db, deviceId, "FALL_EVENT_REJECTED");
    } catch (error) {
      logger.error("기기 경고를 남기지 못함", { traceId, deviceId, err: error });
    }
    await deps.sendOpsAlert({ kind: "FALL_RECORD_REJECTED", subjectId: deviceId, reason, discriminator: eventIdOf(body) ?? reason, traceId });
  }

  /**
   * 보안 이벤트 = 감사 로그 한 줄(G-112). `actor_type` `DEVICE`, `detail.securityEvent = true`.
   * `detail`에 앱 버전·설정 버전을 함께 넣습니다(보안 확인 12/9 #308 S6 나, 부록 B 337번). 설정 버전은 기록에 실린 값입니다.
   */
  function securityEvent(
    deviceId: string,
    action: "DEVICE_EVENT_TOO_OLD" | "DEVICE_EVENT_MISMATCH",
    eventId: string,
    versions: SecurityEventVersions,
    detail: Record<string, unknown>,
    traceId: string,
  ): AuditEntryInput {
    return {
      action,
      actor: { type: "DEVICE", id: deviceId },
      targetId: deviceId,
      result: "FAILURE",
      detail: { securityEvent: true, eventId, appVersion: versions.appVersion, configVersion: versions.configVersion, ...detail },
      eventId: derivedUuid(`${action}:${deviceId}:${eventId}`),
      traceId,
    };
  }

  /**
   * 1단계 시작: 1차 담당자 단계 알림, (켜져 있으면) 보호자 공유 알림, 1단계 확인 타이머(#103).
   * 사건의 `timer_phase`=`READ`·`timer_due_at`=`readTimerDueAt(at)`을 저장한 같은 트랜잭션에서 부릅니다. 타이머는 발송 성공이 아니라 단계에 들어간 시각(`at`)부터 잽니다.
   * 늦게 도착한 기록의 재확인 뒤 1차 시작(#105, 워커)과 같은 공통 함수(`requestFirstStep`)를 씁니다.
   */
  async function notifyFirstStep(
    ctx: OutboxContext,
    input: { incidentId: string; traceId: string; recipientId: string; recipientName: string; isGuardianAlertEnabled: boolean; cameraLabel: string; at: Date },
  ): Promise<FirstStepOutcome> {
    return requestFirstStep(ctx, { alert: config.alert, logger }, input);
  }

  /**
   * 1단계를 시작한 결과를 실시간 알림에 맞춥니다. 1차 부재로 2차 단계로 시작했으면(F-RCP-06, #194) `NOTIFYING_2ND`·2단계입니다.
   * 1·2차 모두 부재면 커밋한 뒤 보낼 운영 알림을 돌려줍니다.
   */
  function afterFirstStep(effect: RealtimeEffect, outcome: FirstStepOutcome, traceId: string): OpsAlertInput | null {
    if (outcome.step === 2) {
      effect.status = "NOTIFYING_2ND";
      effect.step = 2;
    }
    return outcome.isAllAbsent ? absenceOpsAlert({ id: effect.incidentId, traceId }) : null;
  }

  /** 늦게 도착한 기록: 1·2차에게 `INCIDENT_LATE_RECORD`만. 1차 단계 알림·보호자 알림은 재확인 뒤(#105) */
  async function notifyLateRecord(
    ctx: OutboxContext,
    input: { incidentId: string; traceId: string; recipientId: string; recipientName: string; cameraLabel: string; detectedAt: Date },
  ): Promise<void> {
    const { first, second } = await repo.findAlertAssignees(ctx.tx, input.recipientId);
    for (const userId of [first, second]) {
      if (userId) {
        await requestIncidentNotification(ctx, {
          incidentId: input.incidentId,
          userId,
          type: "INCIDENT_LATE_RECORD",
          step: null,
          target: "ASSIGNEE",
          ...renderIncidentNotification("LATE_RECORD", { recipientName: input.recipientName, cameraLabel: input.cameraLabel, at: input.detectedAt }),
          traceId: input.traceId,
        });
      }
    }
  }

  function clipOf(device: AuthenticatedDevice, event: FallEvent | LyingEvent): repo.ClipInsert {
    const { clip } = event.payload;
    return {
      deviceId: device.id,
      fps: Math.round(clip.fps),
      startAt: new Date(clip.startAt),
      frames: clip.frames,
      // 버전을 보내지 않은 옛 클립은 1입니다(07장 `incident_clips`). 지금 버전으로 채우면 z가 있는 것으로 읽힙니다.
      schemaVersion: clip.schemaVersion ?? SKELETON_SCHEMA_VERSION_WITHOUT_Z,
      landmarkModel: clip.landmarkModel ?? LANDMARK_MODEL,
    };
  }

  /**
   * 섀도 낙상 모델 결과(03 F-DET-02, 부록 B 319번): 그 감지 이벤트의 `incident_devices.shadow_model`에 둡니다.
   * 형식이 어긋난 값은 contracts가 이미 버려 `undefined`이고, 보내지 않은 것과 함께 null로 남깁니다. 형식 밖 키는 담지 않습니다.
   * 기록용입니다. 의심 점수·서버 재계산·사건 생성과 병합·체인은 이 값을 읽지 않습니다.
   */
  function shadowModelOf(event: FallEvent): repo.ShadowModelValue | null {
    const shadow = event.payload.shadowModel;
    return shadow ? { version: shadow.version, score: shadow.score } : null;
  }

  /** 회복 확인 대기 사건은 "새 사건으로 이어짐"으로 끝내고 종료 후처리 메시지를 넣습니다(F-ESC-05, F-INC-07). 낙상·누움 새 사건이 같이 씁니다. */
  async function closePendingAsNewIncident(ctx: OutboxContext, pending: repo.IncidentRow[], nextIncidentId: string, at: Date): Promise<void> {
    for (const closedId of await repo.closeRecoveryPendingAsNewIncident(ctx.tx, pending.map((i) => i.id), nextIncidentId, at)) {
      const closed = pending.find((i) => i.id === closedId)!;
      await ctx.enqueue({
        queue: "EMERGENCY",
        message: createEnvelope({
          type: "INCIDENT_CLOSED",
          idempotencyKey: idempotencyKey.incidentClosed(closedId),
          traceId: closed.traceId,
          incidentId: closedId,
          payload: { incidentId: closedId },
        }),
      });
    }
  }

  /**
   * 누움 이벤트(F-DET-04 5번, F-INC-01 3번, 이슈 #174). 한 트랜잭션: 잠금 → 중복 확인 → 기록만 또는 새 사건.
   * - 진행 중인 사건(1·2차 단계, 낙상 체인이든 누움 확인이든)이나 대응 중인 사건이 있으면 새 사건 없이 그 사건에 카메라 기록만 남깁니다.
   * - 회복 확인 대기 사건은 새 사건으로 이어 끝냅니다(`NEW_INCIDENT`).
   * - 새 `LYING_LONG` 사건은 `CONFIRM_ONLY`로 만들고 1차 담당자에게만 `LYING_CHECK`를 보냅니다. 보호자·대상자 본인에게는 보내지 않습니다.
   *   확인 타이머(`READ`, 마감은 낙상과 같음)도 함께 등록합니다. 무응답이면 2차, 2차도 무응답이면 낙상 절차로 넘기는 일은 단계별 처리기가 합니다(#176).
   * 서버는 누움을 다시 판정하지 않습니다. 좌표는 낙상과 같은 직전 10초 클립 한 벌만 저장합니다.
   */
  async function saveLyingEvent(
    device: AuthenticatedDevice,
    event: LyingEvent,
    traceId: string,
  ): Promise<{ result: FallEventResult; effect: RealtimeEffect | null; absenceAlert?: OpsAlertInput | null }> {
    return outbox.transaction(async (ctx) => {
      const { tx } = ctx;
      await lockRecipientIncidents(tx, device.recipientId);
      const replay = await repo.findReceivedEvent(tx, device.id, event.eventId);
      if (replay) {
        return { result: { statusCode: 200, data: { ...replay, incidentMode: true } }, effect: null };
      }
      const now = await repo.dbNow(tx);
      const open = await repo.findOpenIncidents(tx, device.recipientId);
      const attachTo = open.find((i) => CHAIN_ACTIVE.has(i.status)) ?? (await repo.findRespondingIncident(tx, device.recipientId, now, config.incident.contact_view_after_close_min));
      const camera = { deviceId: device.id, eventId: event.eventId, eventType: "LYING_DETECTED", detectedAt: now, shadowModel: null };
      if (attachTo) {
        await repo.insertIncidentDevice(tx, { ...camera, incidentId: attachTo.id });
        return { result: { statusCode: 201, data: { incidentId: attachTo.id, merged: true, incidentMode: true } }, effect: null };
      }

      const recipient = await repo.findRecipient(tx, device.recipientId);
      const pending = open.filter((i) => i.status === "RECOVERY_PENDING");
      const incident = await insertWithDisplayNo(tx, "LYING_LONG", now, (displayNo) =>
        repo.insertIncident(tx, {
          id: randomUUID(),
          displayNo,
          recipientId: device.recipientId,
          type: "LYING_LONG",
          status: "NOTIFYING_1ST",
          escalationMode: "CONFIRM_ONLY",
          isTest: device.isDemoModeAllowed,
          traceId,
          sourceDeviceId: device.id,
          sourceEventId: event.eventId,
          detectedAt: now,
          receivedAt: now,
          deviceSentAt: new Date(event.sentAt),
          configVersion: event.configVersion,
          // 만족한 기준·누움 시작 시각·무동작 시간(G-72, 풀스택 결정 2026-12-05)
          features: { lyingRule: event.payload.rule, lyingSince: event.payload.lyingSince, stillSec: event.payload.stillSec },
          currentStep: 1,
          stepEnteredAt: now,
          timerPhase: "READ",
          timerDueAt: readTimerDueAt(now, config.alert),
          previousIncidentId: pending[0]?.id ?? null,
        }),
      );
      await repo.insertIncidentDevice(tx, { ...camera, incidentId: incident.id });
      await repo.insertClip(tx, incident.id, clipOf(device, event));
      await closePendingAsNewIncident(ctx, pending, incident.id, now);
      // 1차 배정이 없어도 마감에 2차로 넘어가도록 확인 타이머는 늘 등록합니다(낙상의 `requestFirstStep`과 같음).
      await scheduleReadTimer(ctx, config.alert, { incidentId: incident.id, traceId, step: 1, enteredAt: now });

      const assignees = await repo.findAlertAssignees(tx, device.recipientId);
      const { first } = assignees;
      if (first) {
        // 기기 안의 두 시각 차이로 셉니다(낙상 늦음과 같음). 서버 시각과 기기 시각을 섞지 않습니다.
        const lyingMinutes = Math.max(1, Math.round((new Date(event.sentAt).getTime() - new Date(event.payload.lyingSince).getTime()) / 60_000));
        await requestIncidentNotification(ctx, {
          incidentId: incident.id,
          userId: first,
          type: "LYING_CHECK",
          step: 1,
          target: "ASSIGNEE",
          ...renderIncidentNotification("LYING_CHECK", { recipientName: recipient.name, placeLabel: device.label, lyingMinutes }),
          traceId,
        });
      } else {
        logger.warn("1차 담당자가 없어 누움 확인 알림을 만들지 않음", { traceId, incidentId: incident.id });
      }
      const effect: RealtimeEffect = { incidentId: incident.id, recipientId: device.recipientId, status: "NOTIFYING_1ST", step: 1, isNew: true, updatedAt: now, recheckRequestId: null };
      // 1차 부재(F-RCP-06, #194): 누움 확인도 낙상과 같이 2차에게 바로 같은 확인 요청을 보내고 2차 단계로 시작합니다.
      const outcome = await applyFirstStepAbsence(ctx, { alert: config.alert, logger }, { id: incident.id, recipientId: device.recipientId, traceId }, assignees, now);
      const absenceAlert = afterFirstStep(effect, outcome, traceId);
      return { result: { statusCode: 201, data: { incidentId: incident.id, merged: false, incidentMode: true } }, effect, absenceAlert };
    });
  }

  /** 한 트랜잭션: 잠금 → 중복 확인 → 병합 또는 생성 → 보안 이벤트·기기 경고. 커밋 직후 아웃박스가 발행됩니다. */
  async function saveFallEvent(
    device: AuthenticatedDevice,
    event: FallEvent,
    lateness: Lateness,
    check: FallVerification,
    traceId: string,
    options: ReceiveOptions,
  ): Promise<{ result: FallEventResult; isMismatchRepeated: boolean; effect: RealtimeEffect | null; mergeKind: MergeKind | null; absenceAlert?: OpsAlertInput | null }> {
    return outbox.transaction(async (ctx) => {
      let effect: RealtimeEffect | null = null;
      let absenceAlert: OpsAlertInput | null = null;
      const { tx } = ctx;
      await lockRecipientIncidents(tx, device.recipientId);
      const replay = await repo.findReceivedEvent(tx, device.id, event.eventId);
      if (replay) {
        return { result: { statusCode: 200, data: { ...replay, incidentMode: true } }, isMismatchRepeated: false, effect: null, mergeKind: null };
      }

      const now = await repo.dbNow(tx);
      const recipient = await repo.findRecipient(tx, device.recipientId);
      const open = await repo.findOpenIncidents(tx, device.recipientId);
      const active = open.find((i) => CHAIN_ACTIVE.has(i.status));
      // 관리자 모의 낙상(F-ADM-05 8번): 서비스의 사전 확인은 이 잠금 밖이라, 그 사이 같은 대상자에 사건이 생길 수 있습니다.
      // 병합하면 실제 사건에 기기 기록이 붙고 누움 확인 사건이면 실제 체인이 시작되므로, 쓰지 않고 돌려줍니다.
      // `ESCALATED_119`는 `open`에 없지만 새 사건이 처음부터 그 상태일 수 없어, 사전 확인을 지난 뒤 생긴 사건은 여기서 모두 보입니다.
      const blocking = options.mockFall ? open[0] : undefined;
      if (blocking) {
        return {
          result: { statusCode: 201, data: { incidentId: blocking.id, merged: false, incidentMode: true }, mockFallRefused: true },
          isMismatchRepeated: false,
          effect: null,
          mergeKind: null,
        };
      }
      const clip = clipOf(device, event);
      const camera = { deviceId: device.id, eventId: event.eventId, eventType: "FALL_DETECTED", detectedAt: now, shadowModel: shadowModelOf(event) };
      let incidentId: string;
      let merged: boolean;
      let mergeKind: MergeKind | null = null;

      if (active) {
        // 체인이 진행 중인 사건이 있으면 새 체인을 만들지 않습니다. 사건을 만든 시각에서 `incident.merge_window_sec` 안이면 병합
        // (감지한 카메라 목록에 더함), 지났으면 "추가 감지"입니다(F-INC-01 4·5번). 둘 다 `incident_devices`에 한 줄로 남깁니다(07장 4-4).
        incidentId = active.id;
        merged = true;
        mergeKind = mergeKindOf(active.detectedAt, now);
        await repo.insertIncidentDevice(tx, { ...camera, incidentId });
        if (active.type === "LYING_LONG" && active.escalationMode !== "CHAIN") {
          if (await repo.switchLyingToChain(tx, active.id, now, readTimerDueAt(now, config.alert))) {
            await recordIncidentEvent(tx, {
              incidentId: active.id,
              kind: "STEP_CHANGED",
              detail: { reason: "FALL_DETECTED", fromMode: active.escalationMode, toMode: "CHAIN", toStep: 1, eventId: event.eventId },
              occurredAt: now,
            });
            effect = { incidentId: active.id, recipientId: device.recipientId, status: "NOTIFYING_1ST", step: 1, isNew: false, updatedAt: now, recheckRequestId: null };
            const outcome = await notifyFirstStep(ctx, {
              incidentId: active.id,
              traceId: active.traceId,
              recipientId: device.recipientId,
              recipientName: recipient.name,
              isGuardianAlertEnabled: recipient.isGuardianAlertEnabled,
              cameraLabel: device.label,
              at: now,
            });
            absenceAlert = afterFirstStep(effect, outcome, active.traceId);
          }
        } else if (active.lateBySec !== null && active.lateBySec > staleMin * 60) {
          // 밀린 기록: 사건은 먼저 도착한 기록 1건, 좌표는 가장 최근 기록의 것(G-115)
          await repo.replaceClipIfNewer(tx, active.id, clip);
          // 재확인을 기다리는 늦은 기록 사건에 제때 온 낙상이 붙으면, 지금 누워 있다는 근거로 보고 이 사건으로 1차부터 시작합니다.
          // 기다리지 않으면 재확인 처리(#101·#105) 전까지 새 낙상이 알림 없이 붙기만 합니다. 다른 늦은 기록은 재확인을 그대로 기다립니다.
          if (lateness.kind === "ON_TIME" && (await repo.startLateRecordChain(tx, active.id, now, readTimerDueAt(now, config.alert)))) {
            await recordIncidentEvent(tx, {
              incidentId: active.id,
              kind: "STEP_CHANGED",
              detail: { reason: "FALL_DETECTED", fromPhase: "RECHECK", toStep: 1, eventId: event.eventId },
              occurredAt: now,
            });
            effect = {
              incidentId: active.id,
              recipientId: device.recipientId,
              status: "NOTIFYING_1ST",
              step: 1,
              isNew: false,
              updatedAt: now,
              recheckRequestId: null,
              isRecheckEnded: true,
            };
            const outcome = await notifyFirstStep(ctx, {
              incidentId: active.id,
              traceId: active.traceId,
              recipientId: device.recipientId,
              recipientName: recipient.name,
              isGuardianAlertEnabled: recipient.isGuardianAlertEnabled,
              cameraLabel: device.label,
              at: now,
            });
            absenceAlert = afterFirstStep(effect, outcome, active.traceId);
          }
        }
      } else {
        const isLate = lateness.kind === "LATE";
        const id = randomUUID();
        const pending = open.filter((i) => i.status === "RECOVERY_PENDING");
        const incident = await insertWithDisplayNo(tx, "FALL", now, (displayNo) =>
          repo.insertIncident(tx, {
            id,
            displayNo,
            recipientId: device.recipientId,
            type: "FALL",
            status: "NOTIFYING_1ST",
            escalationMode: "CHAIN",
            isTest: device.isDemoModeAllowed,
            traceId,
            sourceDeviceId: device.id,
            sourceEventId: event.eventId,
            // 사건 시각은 서버가 받은 시각입니다. 기기 시각(확정 시각)은 그대로 따로 남깁니다.
            detectedAt: now,
            receivedAt: now,
            confirmedAt: new Date(event.payload.confirmedAt),
            deviceSentAt: new Date(event.sentAt),
            lateBySec: lateness.lateBySec,
            score: Math.round(event.payload.score),
            features: event.payload.features,
            verification: check.verification,
            configVersion: event.configVersion,
            ...(isLate
              ? { currentStep: null, stepEnteredAt: null, timerPhase: "RECHECK" as const, timerDueAt: secondsAfter(now, config.alert.recheck_sec) }
              : { currentStep: 1, stepEnteredAt: now, timerPhase: "READ" as const, timerDueAt: readTimerDueAt(now, config.alert) }),
            previousIncidentId: pending[0]?.id ?? null,
            // 관리자 모의 낙상(F-ADM-05): 새 사건에만 모의 표시를 씁니다. 표시 없이 사건만 남으면 실제 낙상처럼 다뤄지기 때문입니다.
            ...(options.mockFall ? { mockFallScenario: options.mockFall.scenario, mockFallRequestedBy: options.mockFall.requestedBy } : {}),
          }),
        );
        incidentId = incident.id;
        merged = false;
        effect = {
          incidentId,
          recipientId: device.recipientId,
          status: incident.status,
          step: (incident.currentStep as 1 | 2 | null) ?? null,
          isNew: true,
          updatedAt: now,
          recheckRequestId: null,
        };
        await repo.insertIncidentDevice(tx, { ...camera, incidentId });
        await repo.insertClip(tx, incidentId, clip);

        await closePendingAsNewIncident(ctx, pending, incidentId, now);

        const base = { incidentId, traceId, recipientId: device.recipientId, recipientName: recipient.name, cameraLabel: device.label };
        if (isLate) {
          await recordIncidentEvent(tx, { incidentId, kind: "LATE_RECORD", detail: { lateBySec: lateness.lateBySec, eventId: event.eventId }, occurredAt: now });
          // 지금 상태를 새 재확인 좌표로 확인합니다(#105): 요청 번호·재확인 타이머를 같은 트랜잭션에 두고, 요청은 커밋한 뒤 보냅니다(`announce`).
          const recheck = await beginRecheck(ctx, { alert: config.alert }, incident, now, { condition: undefined, isRetry: false });
          effect.recheckRequestId = recheck?.requestId ?? null;
          // {감지 시각}은 서버 시각에서 늦은 만큼 뺀 값입니다(기기 시계를 믿지 않음).
          await notifyLateRecord(ctx, { ...base, detectedAt: new Date(now.getTime() - lateness.lateBySec * 1000) });
        } else {
          absenceAlert = afterFirstStep(effect, await notifyFirstStep(ctx, { ...base, isGuardianAlertEnabled: recipient.isGuardianAlertEnabled, at: now }), traceId);
        }
        // 본인 확인(F-INC-12 1번, #170): 낙상 사건이 생겼고 대상자 폰이 있으면 본인에게도 "넘어지셨나요?"를 같은 트랜잭션에 넣습니다.
        // 관리자 모의 낙상은 대상자 본인 폰에 보내지 않습니다(명세에 정한 것이 없어 #170의 [제안]. 시연 중 본인 폰이 울리지 않게).
        if (!options.mockFall) {
          const phoneIds = await (deps.recipientPhones ?? noRecipientPhones).listActivePhones(tx, device.recipientId);
          await requestSelfChecks(ctx, { incidentId, traceId, phoneIds, at: now });
        }
      }

      let isMismatchRepeated = false;
      if (check.verification === "MISMATCH") {
        const audit = createAuditLog({ store: createAuditStore(tx) });
        await audit.record(
          securityEvent(
            device.id,
            "DEVICE_EVENT_MISMATCH",
            event.eventId,
            { appVersion: await findDeviceAppVersion(tx, device.id), configVersion: versionForAudit(event.configVersion) },
            { incidentId, reasons: check.reasons, clipIssues: check.clipIssues, recomputedScore: check.recomputedScore, reportedScore: event.payload.score },
            traceId,
          ),
        );
        isMismatchRepeated = await repo.isMismatchRepeated(tx, device.id);
      }
      if (check.isConfigStale) {
        await repo.setDeviceWarning(tx, device.id, "CONFIG_STALE");
      }
      return { result: { statusCode: 201, data: { incidentId, merged, incidentMode: true } }, isMismatchRepeated, effect, mergeKind, absenceAlert };
    });
  }

  /** 커밋된 사건 변경을 실시간으로 알립니다. 응답 뒤에 따로 돌고, 실패해도 이벤트 응답은 그대로입니다(훅이 던지지 않지만 한 번 더 막습니다). */
  async function announce(effect: RealtimeEffect, device: AuthenticatedDevice, traceId: string): Promise<void> {
    const hooks = deps.realtime;
    if (!hooks) {
      return;
    }
    try {
      await hooks.incidentUpdated({ ...effect, traceId });
      if (effect.isNew) {
        await hooks.incidentCreated({ incidentId: effect.incidentId, recipientId: effect.recipientId, sourceDeviceId: device.id, traceId });
      }
      if (effect.recheckRequestId) {
        await hooks.recheckRequested?.({ incidentId: effect.incidentId, recipientId: effect.recipientId, requestId: effect.recheckRequestId, traceId });
      }
      if (effect.isRecheckEnded) {
        await hooks.recheckEnded?.({ incidentId: effect.incidentId, traceId });
      }
    } catch (error) {
      logger.error("사건 실시간 알림 실패", { traceId, incidentId: effect.incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  }

  return {
    /** 기기 토큰·기기 상태(401)와 대상자 상태(409)를 형식 검사보다 먼저 봅니다. heartbeat는 대상자가 아직 활성이 아니어도 받습니다. */
    async authenticate(deviceIdParam: string, authorization: string | undefined, body: unknown, traceId: string): Promise<AuthenticatedDevice> {
      const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length).trim() : "";
      const claims = token ? deps.verifyDeviceToken(token) : null;
      if (!claims || claims.deviceId !== deviceIdParam) {
        // 서명이 맞지 않거나 만료된 토큰: 이 기기의 인증 실패로 적습니다(폐기와 구분, 보안 확인 전).
        // 다른 기기의 유효한 토큰으로 이 경로를 부른 경우는 이 기기의 실패가 아니라 적지 않습니다.
        if (token && !claims) {
          await markAuthFailure(deviceIdParam, traceId);
        }
        throw appErrorOf("AUTH_TOKEN_INVALID");
      }
      const device = await repo.findDevice(db, claims.deviceId);
      if (!device || device.tokenId !== claims.tokenId) {
        if (device) {
          await markAuthFailure(device.id, traceId);
        }
        throw appErrorOf("AUTH_TOKEN_INVALID");
      }
      if (device.status !== "ACTIVE" || device.revokedAt !== null) {
        throw appErrorOf("DEVICE_TOKEN_REVOKED");
      }
      // 대상자를 활성으로 바꾸려면 감지 폰이 온라인이어야 하므로(F-RCP-03 5번) heartbeat는 활성이 되기 전에도 받습니다.
      if (device.recipientStatus !== "ACTIVE" && !isHeartbeatBody(body)) {
        if (isFallBody(body)) {
          await rejectFallRecord(device.id, "RECIPIENT_NOT_ACTIVE", body, traceId);
        }
        throw appErrorOf("RECIPIENT_NOT_ACTIVE");
      }
      return { id: device.id, recipientId: device.recipientId, label: device.label, isDemoModeAllowed: device.isDemoModeAllowed };
    },

    /** `options`는 서버 안에서만 넘깁니다(관리자 모의 낙상). 기기 경로는 넘기지 않습니다. */
    async receive(
      device: AuthenticatedDevice,
      body: unknown,
      traceId: string,
      options: ReceiveOptions = {},
    ): Promise<FallEventResult | HeartbeatResult | ActivityBatchResult | ShadowFallRecordResult> {
      const parsed = DeviceEvent.safeParse(body);
      if (!parsed.success) {
        if (isFallBody(body)) {
          await rejectFallRecord(device.id, "VALIDATION_FAILED", body, traceId);
        }
        // 입력값은 담지 않고 필드와 사유 코드만 담습니다.
        throw validationFailed(parsed.error.issues.map((issue) => ({ field: issue.path.map(String).join("."), reason: issue.code })));
      }
      const event = parsed.data;
      if (event.type === "HEARTBEAT") {
        await heartbeats.receive(device, event, traceId);
        return { statusCode: 200, data: null };
      }
      if (event.type === "ACTIVITY_BATCH") {
        return activityBatches.receive(device, event, traceId);
      }
      if (event.type === "SHADOW_FALL_RECORD") {
        // 기록 전용(03 F-DET-02, 06장 3-1, #612): 저장만 하고 아래 사건 흐름(병합·서버 확인·알림·체인)을 타지 않습니다.
        return shadowRecords.receive(device, event, traceId);
      }
      if (event.type === "LYING_DETECTED") {
        // API의 핵심 구간(F-OPS-03 OpenTelemetry, #168): 사건 저장과 첫 알림 요청까지. 계측이 꺼져 있으면 아무 일도 하지 않습니다.
        const { result, effect, absenceAlert } = await withSpan("device_event.lying.save", { "app.trace_id": traceId, "app.device_id": device.id }, async (span) => {
          const saved = await saveLyingEvent(device, event, traceId);
          span.setAttribute("app.status_code", saved.result.statusCode);
          return saved;
        });
        if (effect) {
          void announce(effect, device, traceId);
        }
        if (absenceAlert) {
          await deps.sendOpsAlert(absenceAlert);
        }
        logger.info("누움 이벤트 처리", { traceId, incidentId: result.data.incidentId, deviceId: device.id, merged: result.data.merged, isReplay: result.statusCode === 200 });
        return result;
      }

      // 늦음은 기기의 두 시각 차이(sentAt − confirmedAt)로 셉니다. 서버 시각보다 앞선 확정 시각도 거부하지 않습니다.
      const lateness = classifyLateness(event.sentAt, event.payload.confirmedAt, staleMin);
      if (lateness.kind === "TOO_OLD") {
        const audit = createAuditLog({ store: createAuditStore(db) });
        const versions = { appVersion: await findDeviceAppVersion(db, device.id), configVersion: versionForAudit(event.configVersion) };
        await audit.record(securityEvent(device.id, "DEVICE_EVENT_TOO_OLD", event.eventId, versions, { lateBySec: lateness.lateBySec }, traceId));
        await rejectFallRecord(device.id, "EVENT_TOO_OLD", event, traceId);
        await checkSecurityEventBurst(device.id, traceId);
        throw appErrorOf("EVENT_TOO_OLD");
      }

      const replay = await repo.findReceivedEvent(db, device.id, event.eventId);
      if (replay) {
        return { statusCode: 200, data: { ...replay, incidentMode: true } };
      }

      // 버전 값은 DB 보관에서 찾을 수 있어 먼저 기다린 뒤, 판정은 그 값으로 동기 계산합니다(계산식은 그대로, #673).
      const fallConfig = await deps.resolveFallConfig(event.configVersion);
      // 서버 현재 버전은 `MISMATCH`일 때만 읽습니다(`CONFIG_STALE`은 그때만 붙음). `OK` 접수에는 DB 읽기를 더하지 않습니다.
      const firstCheck = verifyFallEvent(event, () => fallConfig);
      const check = firstCheck.verification === "MISMATCH" ? verifyFallEvent(event, () => fallConfig, await currentConfigVersionOrNull(traceId)) : firstCheck;
      const { result, isMismatchRepeated, effect, mergeKind, absenceAlert } = await withSpan(
        "device_event.fall.save",
        { "app.trace_id": traceId, "app.device_id": device.id, "app.verification": check.verification },
        async (span) => {
          const saved = await saveFallEvent(device, event, lateness, check, traceId, options);
          span.setAttribute("app.status_code", saved.result.statusCode);
          return saved;
        },
      );
      if (effect) {
        // 응답을 기다리게 하지 않습니다. Redis가 느리거나 꺼져 있어도 낙상 접수(P0)는 바로 끝나야 합니다. `announce`는 던지지 않습니다.
        void announce(effect, device, traceId);
      }
      if (check.verification === "MISMATCH" && result.statusCode === 201 && result.mockFallRefused !== true) {
        // 보안 이벤트(`DEVICE_EVENT_MISMATCH`)를 남긴 트랜잭션이 커밋된 뒤입니다.
        await checkSecurityEventBurst(device.id, traceId);
      }
      if (absenceAlert) {
        await deps.sendOpsAlert(absenceAlert);
      }
      if (isMismatchRepeated) {
        await deps.sendOpsAlert({ kind: "SCORE_MISMATCH_REPEATED", subjectId: device.id, reason: "SCORE_MISMATCH", discriminator: event.eventId, traceId });
      }
      logger.info("낙상 이벤트 처리", {
        traceId,
        incidentId: result.data.incidentId,
        deviceId: device.id,
        merged: result.data.merged,
        mergeKind,
        isMockFallRefused: result.mockFallRefused === true,
        isReplay: result.statusCode === 200,
        verification: check.verification,
        lateness: lateness.kind,
        isMockFall: options.mockFall !== undefined,
      });
      return result;
    },
  };
}

export type DeviceEventService = ReturnType<typeof createDeviceEventService>;

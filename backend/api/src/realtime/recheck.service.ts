import { createHash, randomUUID } from "node:crypto";
import type { IncidentStatus, PostureSummary, WsMessage } from "@ai-care/contracts";
import { createAuditLog, recheckFramesRejectedTotal, testLabel, type DetectionConfig, type Logger, type SendOpsAlert } from "@ai-care/shared";
import { createAuditStore, schema } from "@ai-care/shared/db";
import { recordIncidentEvent } from "@ai-care/shared/incident";
import {
  advanceDeviceRecheckSeq,
  countRecheckRejection,
  isSupersededRecheckRequest,
  markRecheckVerified,
  readCameraPresence,
  recordFrameForJudgment,
  startRecheckJudgment,
  storeLatestFrame,
  storePostureSummary,
  type RedisLike,
} from "@ai-care/shared/realtime";
import { eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { findDevice } from "../devices/device-events.repository.js";
import { createSecurityEventBurstCheck, findDeviceAppVersion, versionForAudit } from "../devices/security-events.js";
import type { IncidentModeService } from "./incident-mode.service.js";
import * as repo from "./repository.js";

// 사건 모드의 좌표(`SKELETON_FRAME`) 받기와 재확인 좌표의 검사 (명세 03 F-DET-07 "재확인 좌표의 검사", 이슈 #101).
// 재확인 좌표 검사는 `보안 확인 전`(회의1202 27번)입니다. 이슈의 값 그대로 구현했고 확정된 규칙이 아닙니다.

type Db = NodePgDatabase<typeof schema>;
type SkeletonFrameMessage = Extract<WsMessage, { type: "SKELETON_FRAME" }>;

/**
 * "같은 폰의 반복 거부"의 횟수. 명세에 숫자가 없고 설정 키도 없어 두 번째 거부부터 보안 이벤트로 남기는 값으로 두었습니다.
 * 반복 거부로 본 폰의 좌표로는 새 좌표 요청을 다시 내지 않습니다(`reject` 참고).
 * 키가 생기면 설정에서 읽습니다(PR 본문 "확인이 필요한 점").
 */
export const RECHECK_REPEAT_REJECTION_COUNT = 2;

/**
 * 정상 기기에서 생기지 않는 거부 사유. 첫 거부부터 보안 이벤트로 남깁니다(보안 확인 12/9 #308 S7 덧붙임, 부록 B 337번, #406).
 * 나머지 사유는 `RECHECK_REPEAT_REJECTION_COUNT`번째부터입니다.
 */
export const FIRST_REJECTION_SECURITY_REASONS: ReadonlySet<RecheckRejectReason> = new Set<RecheckRejectReason>(["TOKEN_INVALID", "NOT_LINKED_DEVICE"]);

export type RecheckRejectReason = "TOKEN_INVALID" | "NOT_LINKED_DEVICE" | "REQUEST_ID_MISMATCH" | "REQUEST_ID_MISSING" | "SEQ_NOT_INCREASING" | "STALE_FRAME";

/** 상태 조회에 실려 온 자세 요약 한 건(F-ESC-11). `recheckRequestId`·`seq`는 재확인 중에만 의미가 있습니다. */
export interface PostureSummaryInput {
  /** 이 기기가 사건 모드를 유지하는 사건 */
  incidentId: string;
  posture: PostureSummary;
  recheckRequestId?: string | undefined;
  seq?: number | undefined;
  traceId: string;
}

export type SummaryOutcome =
  | { kind: "ACCEPTED"; isRecheck: boolean }
  | { kind: "IGNORED"; reason: "UNKNOWN_INCIDENT" }
  | { kind: "REJECTED"; reason: RecheckRejectReason; reissuedRequestId: string | null };

export type FrameOutcome =
  | { kind: "ACCEPTED"; isRecheck: boolean }
  | { kind: "IGNORED"; reason: "DEVICE_MISMATCH" | "UNKNOWN_INCIDENT" }
  | { kind: "REJECTED"; reason: RecheckRejectReason; reissuedRequestId: string | null };

/** 연결을 맺은 기기. 토큰 확인은 연결 때(`AUTH`)와 재확인 좌표를 받을 때마다 합니다. */
export interface FrameDevice {
  id: string;
  recipientId: string;
  tokenId: string;
}

export interface RecheckDeps {
  db: Db;
  redis: RedisLike;
  config: Pick<DetectionConfig, "alert" | "security">;
  modes: Pick<IncidentModeService, "publishCommand">;
  /** 같은 기기의 보안 이벤트 몰림 알림(`DEVICE_SECURITY_EVENT_BURST`, #406). 기기 번호와 건수만 싣습니다. */
  sendOpsAlert: SendOpsAlert;
  logger: Logger;
  /**
   * 좌표를 저장한 뒤 회복을 봅니다(#109, F-ESC-05 2번). 판정 자료가 회복이면 사건을 회복 확인 대기로 두고 회복 통보를 보냅니다(119 뒤면 정상 회복 알림).
   * 던지지 않습니다. 없으면 회복은 단계를 넘기기 전 확인(워커)과 재확인 판정이 봅니다.
   */
  applyRecovery?: (incident: { id: string; status: IncidentStatus; recoveredAt: Date | null; traceId: string }) => Promise<unknown>;
}

/** 같은 기기의 같은 기록은 같은 값이라 감사 로그에 한 줄만 남습니다. */
function derivedUuid(name: string): string {
  const h = createHash("sha256").update(name).digest("hex");
  const variant = ((parseInt(h[16] as string, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function createRecheckService(deps: RecheckDeps) {
  const { db, redis, config, modes, logger } = deps;
  const checkSecurityEventBurst = createSecurityEventBurstCheck({ db, config, sendOpsAlert: deps.sendOpsAlert, logger });

  /**
   * 재확인 요청 번호를 새로 내고 그 대상자의 감지 기기에 `RECHECK_REQUEST`를 보냅니다. 재확인을 시작하는 #105와, 좌표를 거부했을 때의 "새 좌표 요청"이 씁니다.
   * `expectedCurrent`를 주면 그 번호가 지금 번호일 때만 바꿉니다. 끝난 사건이면 null.
   * `afterChange`는 번호를 바꾼 뒤, 기기에 요청을 보내기 전에 부릅니다. 기기가 요청에 바로 답해도 그 앞의 기록이 이미 있게 하려는 것입니다.
   */
  async function issueRecheckRequest(input: {
    incidentId: string;
    recipientId: string;
    traceId: string;
    expectedCurrent?: string;
    afterChange?: () => Promise<unknown>;
  }): Promise<string | null> {
    const requestId = randomUUID();
    const changed = await repo.setRecheckRequest(db, input.incidentId, requestId, input.expectedCurrent);
    if (!changed) {
      return null;
    }
    await startRecheckJudgment(redis, input.incidentId, requestId, changed.previous);
    await input.afterChange?.();
    const devices = await repo.findRecipientDevices(db, input.recipientId);
    await modes.publishCommand(
      devices.map((d) => d.id),
      { type: "RECHECK_REQUEST", payload: { incidentId: input.incidentId, recheckRequestId: requestId } },
      input.traceId,
    );
    return requestId;
  }

  /**
   * 거부한 좌표: 판정에 쓰지 않고, 새 좌표를 요청하며, 같은 폰이 반복하면 보안 이벤트(감사 로그 한 줄)로 남깁니다.
   * `TOKEN_INVALID`·`NOT_LINKED_DEVICE`는 첫 거부부터 남깁니다(#406). 보안 이벤트를 남기면 같은 기기의 몰림도 셉니다.
   * 새 좌표 요청은 그 폰의 거부가 반복 거부가 되기 전까지만 냅니다. 새 요청은 모든 카메라의 요청 번호를 바꾸고 회복 계산을 처음부터 다시 하게 하므로,
   * 시계가 틀리거나 늦게 닿는 폰 하나가 거부될 때마다 요청을 내면 정상 카메라까지 끝내 "판정 불가"가 되고 이력·감사 로그가 끝없이 쌓입니다.
   */
  async function reject(
    device: FrameDevice,
    incident: repo.IncidentModeRow,
    reason: RecheckRejectReason,
    traceId: string,
    options: { mayReissue: boolean },
  ): Promise<Extract<FrameOutcome, { kind: "REJECTED" }>> {
    const currentId = incident.recheckRequestId as string;
    const count = await countRecheckRejection(redis, incident.id, device.id);
    if (count >= RECHECK_REPEAT_REJECTION_COUNT || FIRST_REJECTION_SECURITY_REASONS.has(reason)) {
      // `eventId`가 요청 번호마다 같아 같은 요청의 거부가 여러 번이어도 한 줄입니다. detail에는 코드·ID와 버전 값만 넣습니다.
      // 설정 버전은 그 사건의 `incidents.config_version`입니다(부록 B 337번).
      await createAuditLog({ store: createAuditStore(db) }).record({
        action: "DEVICE_RECHECK_REJECTED",
        actor: { type: "DEVICE", id: device.id },
        targetId: device.id,
        result: "FAILURE",
        detail: {
          securityEvent: true,
          incidentId: incident.id,
          reason,
          rejectionCount: count,
          appVersion: await findDeviceAppVersion(db, device.id),
          configVersion: versionForAudit(incident.configVersion),
        },
        eventId: derivedUuid(`DEVICE_RECHECK_REJECTED:${device.id}:${incident.id}:${currentId}`),
        traceId,
      });
      await checkSecurityEventBurst(device.id, traceId);
    }
    let reissuedRequestId: string | null = null;
    if (options.mayReissue && count < RECHECK_REPEAT_REJECTION_COUNT) {
      // 거부 이력은 새 요청을 기기에 보내기 전에 남깁니다. 요청을 보낸 뒤에 남기면, 요청을 받은 쪽이 이력을 읽을 때 아직 없을 수 있습니다(#101).
      reissuedRequestId = await issueRecheckRequest({
        incidentId: incident.id,
        recipientId: incident.recipientId,
        traceId,
        expectedCurrent: currentId,
        afterChange: () => recordIncidentEvent(db, { incidentId: incident.id, kind: "RECHECK_DATA_REJECTED", detail: { reason, deviceId: device.id } }),
      });
    }
    logger.warn("재확인 좌표를 받지 않음", { traceId, incidentId: incident.id, deviceId: device.id, reason, rejectionCount: count });
    // 지표 `recheck_frames_rejected_total`(F-OPS-02 "재확인 좌표 거부 건수", #168). 거부할 때마다 셉니다(이력·감사 로그는 일부만 남김).
    recheckFramesRejectedTotal.inc({ reason, test: testLabel(incident.isTest) });
    return { kind: "REJECTED", reason, reissuedRequestId };
  }

  /**
   * 사건에 감지 폰 보고(`incidents.posture_summary`)를 남기거나 지웁니다. 실시간 좌표가 `alert.recheck_stale_sec` 넘게 없을 때만 남깁니다(F-ESC-11 2번,
   * 사건 상세의 `chain.observation`이 "실시간 연결 끊김"을 보이는 근거). 좌표가 다시 들어오면 다음 요약을 받을 때 지웁니다.
   */
  async function syncIncidentObservation(incidentId: string, posture: PostureSummary, receivedAtMs: number): Promise<void> {
    const cameras = await readCameraPresence(redis, incidentId);
    const lastFrameAtMs = Math.max(0, ...cameras.map((c) => c.lastFrameAtMs));
    const isRealtimeDown = receivedAtMs - lastFrameAtMs > config.alert.recheck_stale_sec * 1000;
    await db
      .update(schema.incidents)
      .set(isRealtimeDown ? { postureSummary: posture, postureSummaryAt: new Date(receivedAtMs) } : { postureSummary: null, postureSummaryAt: null })
      .where(eq(schema.incidents.id, incidentId));
  }

  return {
    issueRecheckRequest,

    /**
     * 사건 모드의 감지 폰이 상태 조회(`GET /devices/{deviceId}/state`)에 실어 보낸 자세 요약을 받습니다(명세 03 F-ESC-11, 이슈 #177).
     * 재확인 중이면 재확인 좌표와 같은 검사(요청 번호, 순번)를 하고 통과한 요약만 재확인에 씁니다. 순번은 같은 폰의 좌표와 이어서 셉니다(부록 B 270번).
     * 받은 시각은 서버가 받은 시각이라 이 자리에서는 검사하지 않고, 판정할 때 `alert.recheck_summary_stale_sec` 안인지 봅니다(`decideRecheck`).
     * 재확인 중인데 요청 번호가 없는 요약은 오류가 아닙니다(기기가 아직 번호를 받기 전). 재확인에는 쓰지 않고 거부로 세지도 않으며, 응답이 번호를 알려 줍니다.
     * 호출하는 쪽(상태 조회)이 기기 토큰과 "이 기기의 대상자가 이 사건 모드의 대상자"임을 이미 확인했습니다.
     */
    async handleSummary(device: FrameDevice, input: PostureSummaryInput): Promise<SummaryOutcome> {
      const incident = await repo.findIncident(db, input.incidentId);
      if (!incident || incident.recipientId !== device.recipientId) {
        logger.warn("연결된 사건이 아닌 자세 요약을 버림", { traceId: input.traceId, deviceId: device.id });
        return { kind: "IGNORED", reason: "UNKNOWN_INCIDENT" };
      }
      const receivedAtMs = await redis.time();
      const isRecheckActive = incident.recheckRequestId !== null && incident.recheckResult === null && repo.isRecheckOpenIncident(incident);
      let verifiedRequestId: string | null = null;
      if (isRecheckActive && input.recheckRequestId !== undefined) {
        const current = incident.recheckRequestId as string;
        if (input.recheckRequestId !== current) {
          // 새 요청이 나간 직후에 오는 바로 앞 번호의 요약은 거부하되 또 요청하지 않습니다(좌표와 같음).
          const isInFlight = await isSupersededRecheckRequest(redis, incident.id, input.recheckRequestId);
          return reject(device, incident, "REQUEST_ID_MISMATCH", input.traceId, { mayReissue: !isInFlight });
        }
        if (input.seq === undefined || !(await advanceDeviceRecheckSeq(redis, { incidentId: incident.id, recheckRequestId: current, deviceId: device.id, seq: input.seq }))) {
          return reject(device, incident, "SEQ_NOT_INCREASING", input.traceId, { mayReissue: true });
        }
        if (!(await repo.recordRecheckSeq(db, incident.id, current, input.seq))) {
          // 검사하는 사이 새 요청이 나감. 앞 번호의 요약이므로 쓰지 않고 또 요청하지도 않습니다.
          return reject(device, incident, "REQUEST_ID_MISMATCH", input.traceId, { mayReissue: false });
        }
        verifiedRequestId = current;
      }
      await storePostureSummary(redis, incident.id, { deviceId: device.id, requestId: verifiedRequestId, posture: input.posture, receivedAtMs });
      await syncIncidentObservation(incident.id, input.posture, receivedAtMs);
      return { kind: "ACCEPTED", isRecheck: verifiedRequestId !== null };
    },

    /** 연결을 맺은 기기가 보낸 `SKELETON_FRAME` 한 건을 처리합니다. */
    async handleFrame(device: FrameDevice, message: SkeletonFrameMessage): Promise<FrameOutcome> {
      const frame = message.payload;
      const traceId = message.traceId;
      if (frame.deviceId !== device.id) {
        logger.warn("다른 기기 번호가 실린 좌표를 버림", { traceId, deviceId: device.id });
        return { kind: "IGNORED", reason: "DEVICE_MISMATCH" };
      }
      const incident = await repo.findIncident(db, frame.incidentId);
      if (!incident || incident.recipientId !== device.recipientId) {
        logger.warn("연결된 사건이 아닌 좌표를 버림", { traceId, deviceId: device.id });
        return { kind: "IGNORED", reason: "UNKNOWN_INCIDENT" };
      }

      // 받은 시각은 Redis 서버 시각입니다. 재확인 판정(워커)이 같은 시계로 "받은 지 10초"를 잽니다(#105 독립 검토 minor 6번).
      const receivedAtMs = await redis.time();
      const isRecheckActive = incident.recheckRequestId !== null && incident.recheckResult === null && repo.isRecheckOpenIncident(incident);
      const store = async (recheckRequestId: string | null): Promise<void> => {
        const input = {
          incidentId: incident.id,
          deviceId: device.id,
          posture: frame.posture,
          lm: frame.lm,
          recheckRequestId,
          seq: frame.seq,
          receivedAtMs,
        };
        await storeLatestFrame(redis, input);
        await recordFrameForJudgment(redis, input, { recoveryHoldSec: config.alert.recovery_hold_sec, frameGapSec: config.alert.unobserved_frame_gap_sec });
        // 앉음·섬이 `alert.recovery_hold_sec` 이어졌으면 이 좌표에서 바로 회복을 적용합니다(#109).
        await deps.applyRecovery?.({ id: incident.id, status: incident.status as IncidentStatus, recoveredAt: incident.recoveredAt, traceId: incident.traceId });
      };

      if (!isRecheckActive) {
        await store(null);
        return { kind: "ACCEPTED", isRecheck: false };
      }

      // 재확인 중: 토큰 → 연결된 폰 → 요청 번호 → 받은 시각 10초 → 순번 순서로 모두 통과해야 판정에 씁니다.
      const current = incident.recheckRequestId as string;
      const row = await findDevice(db, device.id);
      if (!row || row.tokenId !== device.tokenId || row.status !== "ACTIVE" || row.revokedAt !== null) {
        return reject(device, incident, "TOKEN_INVALID", traceId, { mayReissue: false });
      }
      if (row.recipientId !== incident.recipientId) {
        return reject(device, incident, "NOT_LINKED_DEVICE", traceId, { mayReissue: false });
      }
      if (frame.recheckRequestId === null) {
        // 기기가 아직 `RECHECK_REQUEST`를 받기 전에 보낸 좌표입니다. 쓰지는 않지만 새 요청을 내지도 않습니다(요청이 이미 가는 중).
        return reject(device, incident, "REQUEST_ID_MISSING", traceId, { mayReissue: false });
      }
      if (frame.recheckRequestId !== current) {
        // 새 요청이 나간 직후에 오는 바로 앞 번호의 좌표는 거부하되 또 요청하지 않습니다.
        const isInFlight = await isSupersededRecheckRequest(redis, incident.id, frame.recheckRequestId);
        return reject(device, incident, "REQUEST_ID_MISMATCH", traceId, { mayReissue: !isInFlight });
      }
      const sentAtMs = Date.parse(message.ts);
      if (Number.isNaN(sentAtMs) || Math.abs(receivedAtMs - sentAtMs) > config.alert.recheck_stale_sec * 1000) {
        return reject(device, incident, "STALE_FRAME", traceId, { mayReissue: true });
      }
      // 순번은 카메라마다 따로 늘어납니다. 이 카메라가 이 요청 번호로 이미 보낸 순번보다 커야 합니다.
      if (!(await advanceDeviceRecheckSeq(redis, { incidentId: incident.id, recheckRequestId: current, deviceId: device.id, seq: frame.seq }))) {
        return reject(device, incident, "SEQ_NOT_INCREASING", traceId, { mayReissue: true });
      }
      if (!(await repo.recordRecheckSeq(db, incident.id, current, frame.seq))) {
        // 검사하는 사이 새 요청이 나감. 앞 번호의 좌표이므로 쓰지 않고 또 요청하지도 않습니다.
        return reject(device, incident, "REQUEST_ID_MISMATCH", traceId, { mayReissue: false });
      }
      await store(current);
      await markRecheckVerified(redis, incident.id, current);
      return { kind: "ACCEPTED", isRecheck: true };
    },
  };
}

export type RecheckService = ReturnType<typeof createRecheckService>;

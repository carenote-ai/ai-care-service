import { createHash, randomUUID } from "node:crypto";
import { idempotencyKey, type LiveExtensionResponse, type LiveTokenResponse, type Role } from "@ai-care/contracts";
import {
  appErrorOf,
  createAuditLog,
  emergencyAuditPolicyFromConfig,
  notFound,
  withEmergencyAudit,
  type AuditFallbackInfo,
  type AuditLog,
  type DetectionConfig,
  type Logger,
} from "@ai-care/shared";
import { createAuditStore } from "@ai-care/shared/db";
import { createEnvelope, SQS_MAX_DELAY_SEC, type DbExecutor, type Outbox, type OutboxContext } from "@ai-care/shared/queue";
import { liveRoomNameOf, signLiveKitToken, verifyLiveKitWebhook, type LiveKitConfig, type NotifyIncidentUpdated } from "@ai-care/shared/realtime";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { schema } from "@ai-care/shared/db";
import { z } from "zod";
import { assertRecipientAccess } from "../auth/assignment.js";
import { isOpenStatus } from "../incidents/incident-access.js";
import * as repo from "./live.repository.js";
import type { LiveTicketStore } from "./ws-ticket.js";

// 실시간 열람 시간과 열람 감사 로그 (명세 03 F-LIVE-01·F-LIVE-05, 06장 3-5, 인프라 3.20.4, 이슈 #182).
//
// 열람 시간: 1차 알림을 보낸 시각부터 `incident.live_link_ttl_min`분. 방 행(`live_rooms`)은 처음 열람 토큰을 받을 때 만들고,
//   같은 트랜잭션에 만료 지연 메시지 `LINK_EXPIRE`·`LIVE_ROOM_CLOSE`를 넣습니다. 연장할 때마다 새 만료 시각으로 두 메시지를 다시 넣고,
//   꺼낸 쪽(워커)이 지난 만료 시각의 메시지를 버립니다.
// 누가 보나: 이 대상자의 1·2차 담당자(`alertAssigneeOnly`)와 공유 알림이 켜진 대상자의 보호자. 관리자는 라우터가 막습니다(01장 7 S17).
// 연장: 사건이 진행 중일 때 1·2차만, 누른 시각부터 다시 `live_link_ttl_min`분, 사건당 `incident.live_extend_max_count`번(G-75).
// 토큰: 스켈레톤 구독은 1회용 `wsTicket`(`live.ws_ticket_ttl_sec`와 남은 시간 중 짧은 쪽), 영상은 구독만 되는 LiveKit 시청 토큰(남은 시간).
//   영상에 동의하지 않았거나 영상 기능이 꺼져 있으면 `video`는 `null`입니다(200, G-76. 보안 문서 3.2는 403이라 보안 확인 전).
// 감사 로그 `INCIDENT_LIVE_VIEWED`: 토큰을 받을 때(비상 기록 대상, F-OPS-05), 스켈레톤 구독이 끝날 때(본 초), 영상 입장·퇴장 webhook(본 초).
//   연장은 `INCIDENT_LIVE_EXTENDED`(연장과 같은 트랜잭션). 로그·감사 로그에 토큰·티켓·방 이름을 남기지 않습니다.

export interface LiveDeps {
  db: NodePgDatabase<typeof schema>;
  outbox: Pick<Outbox, "transaction">;
  config: DetectionConfig;
  logger: Logger;
  tickets: LiveTicketStore;
  /** LiveKit 설정. 없으면 영상 기능이 꺼진 것으로 봅니다. */
  liveKit: LiveKitConfig | null;
  /** 감사 로그. 생략하면 DB에 저장하는 기본 구현입니다. 시험에서 저장 실패를 흉내 낼 때 넘깁니다. */
  auditLog?: AuditLog;
  onAuditFallback?: (info: AuditFallbackInfo) => void | Promise<void>;
  /** 연장이 커밋된 뒤 열린 화면에 `INCIDENT_UPDATED`를 보냅니다(사건 상세의 `live.expiresAt`이 바뀜). */
  incidentUpdated?: NotifyIncidentUpdated;
  /** 시험용 시계(초). LiveKit 토큰과 webhook 시각 확인에만 씁니다. 열람 시간은 DB 시각으로 봅니다. */
  nowSec?: () => number;
}

export interface LiveActor {
  userId: string;
  role: Role;
}

const MIN_MS = 60_000;

/** LiveKit 참가자 이름. 시청자는 `viewer:<사용자 ID>:<무작위>`로 만들어 webhook에서 누가 봤는지 압니다. */
const VIEWER_PREFIX = "viewer:";
const viewerIdentity = (userId: string): string => `${VIEWER_PREFIX}${userId}:${randomUUID().slice(0, 8)}`;
function userIdOfIdentity(identity: string): string | null {
  if (!identity.startsWith(VIEWER_PREFIX)) return null;
  const userId = identity.slice(VIEWER_PREFIX.length).split(":")[0] ?? "";
  return z.uuid().safeParse(userId).success ? userId : null;
}

/** webhook 본문 가운데 쓰는 것만. 나머지는 읽지 않습니다. */
const WebhookEvent = z.looseObject({
  event: z.string(),
  id: z.string().optional(),
  createdAt: z.coerce.number().optional(),
  room: z.looseObject({ name: z.string() }).optional(),
  participant: z.looseObject({ identity: z.string(), joinedAt: z.coerce.number().optional() }).optional(),
});

/** webhook 이벤트 ID로 감사 로그 `event_id`(UUID 모양)를 만듭니다. 같은 webhook이 다시 와도 한 줄만 남습니다. */
function eventIdOf(webhookId: string): string {
  const hex = createHash("sha256").update(`livekit-webhook:${webhookId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function createLiveService(deps: LiveDeps) {
  const { db, outbox, config, logger, tickets, liveKit } = deps;
  const ttlMs = config.incident.live_link_ttl_min * MIN_MS;
  const audit = deps.auditLog ?? createAuditLog({ store: createAuditStore(db) });
  const auditPolicy = emergencyAuditPolicyFromConfig(config);
  const nowSec = deps.nowSec ?? (() => Math.floor(Date.now() / 1000));

  /** 열람할 수 있는 사람인지. 1·2차 담당자, 또는 공유 알림이 켜진 대상자에 연결된 보호자. */
  async function authorizeViewer(executor: DbExecutor, actor: LiveActor, incident: repo.LiveIncident): Promise<void> {
    if (actor.role === "GUARDIAN") {
      await assertRecipientAccess(executor, actor, incident.recipientId);
      // 공유 알림이 꺼진 대상자는 연결되지 않은 것과 같은 응답을 씁니다(사건 상세와 같음).
      if (!incident.isGuardianAlertEnabled) throw appErrorOf("RECIPIENT_NOT_ASSIGNED");
      return;
    }
    if (actor.role !== "CARE_WORKER" && actor.role !== "SOCIAL_WORKER") {
      throw appErrorOf("AUTH_ROLE_FORBIDDEN");
    }
    await assertRecipientAccess(executor, actor, incident.recipientId, { alertAssigneeOnly: true });
  }

  /** 만료 지연 메시지 두 개를 같은 트랜잭션에 넣습니다. 지연은 DB 시각으로 잰 남은 시간입니다. */
  async function scheduleExpiry(ctx: OutboxContext, room: { id: string; incidentId: string; expiresAt: Date }, now: Date, traceId: string): Promise<void> {
    const delaySec = Math.max(0, Math.ceil((room.expiresAt.getTime() - now.getTime()) / 1000));
    if (delaySec > SQS_MAX_DELAY_SEC) {
      // `live_link_ttl_min`이 15분을 넘으면 SQS 지연 한도를 넘습니다. 일찍 닫지 않게 저장 전에 멈춥니다.
      throw new Error("열람 시간이 SQS 지연 한도보다 깁니다");
    }
    const expectedExpiresAt = room.expiresAt.toISOString();
    const payload = { liveRoomId: room.id, expectedExpiresAt };
    await ctx.enqueue({
      queue: "EMERGENCY",
      delaySec,
      message: createEnvelope({ type: "LINK_EXPIRE", idempotencyKey: idempotencyKey.linkExpire(room.id, expectedExpiresAt), traceId, incidentId: room.incidentId, payload }),
    });
    await ctx.enqueue({
      queue: "EMERGENCY",
      delaySec,
      message: createEnvelope({ type: "LIVE_ROOM_CLOSE", idempotencyKey: idempotencyKey.liveRoomClose(room.id, expectedExpiresAt), traceId, incidentId: room.incidentId, payload }),
    });
  }

  /**
   * 사건의 방 행을 돌려줍니다. 없으면 1차 발송 시각 기준의 열람 시간이 남아 있을 때만 만들고 만료 메시지를 넣습니다.
   * 1차 알림 전이거나 열람 시간이 이미 지났으면 만들지 않고 null.
   */
  async function ensureRoom(ctx: OutboxContext, incident: repo.LiveIncident, now: Date, traceId: string): Promise<repo.LiveRoom | null> {
    const existing = await repo.findRoomByIncident(ctx.tx, incident.id);
    if (existing) return existing;
    if (incident.step1NotifiedAt === null) return null;
    const expiresAt = new Date(incident.step1NotifiedAt.getTime() + ttlMs);
    if (expiresAt.getTime() <= now.getTime()) return null;
    const created = await repo.insertRoom(ctx.tx, {
      incidentId: incident.id,
      roomName: liveRoomNameOf(incident.id),
      openedAt: incident.step1NotifiedAt,
      expiresAt,
      // 방을 만들 때의 동의와 영상 기능. 토큰을 줄 때마다 지금의 동의를 다시 봅니다(01장 7 S7).
      isVideoEnabled: liveKit !== null && incident.liveVideoConsentedAt !== null,
    });
    if (!created) {
      // 다른 요청이 먼저 만들었습니다. 그쪽이 만료 메시지를 넣었습니다.
      return repo.findRoomByIncident(ctx.tx, incident.id);
    }
    await scheduleExpiry(ctx, created, now, traceId);
    return created;
  }

  const isRoomOpen = (room: repo.LiveRoom | null, now: Date): room is repo.LiveRoom =>
    room !== null && room.closedAt === null && room.expiresAt.getTime() > now.getTime();

  return {
    /**
     * `POST /incidents/{incidentId}/live-tokens` — 진행 중인 사건의 열람 시간 안에서만 줍니다. 끝난 사건·열람 시간이 지난 사건은 403 `LIVE_ACCESS_EXPIRED`.
     * 권한 검사 → 토큰 만들기 → 감사 로그 한 번(제한 시간 안) → 저장이 안 되면 비상 기록 후 응답(F-LIVE-05, F-OPS-05).
     */
    async issueTokens(actor: LiveActor, incidentId: string, traceId: string): Promise<LiveTokenResponse> {
      const incident = await repo.findLiveIncident(db, incidentId);
      if (!incident) throw notFound();
      await authorizeViewer(db, actor, incident);
      if (!isOpenStatus(incident.status)) throw appErrorOf("LIVE_ACCESS_EXPIRED");

      const { room, now } = await outbox.transaction(async (ctx) => {
        const at = await repo.dbNow(ctx.tx);
        return { room: await ensureRoom(ctx, incident, at, traceId), now: at };
      });
      if (!isRoomOpen(room, now)) throw appErrorOf("LIVE_ACCESS_EXPIRED");
      const remainingSec = Math.floor((room.expiresAt.getTime() - now.getTime()) / 1000);
      if (remainingSec < 1) throw appErrorOf("LIVE_ACCESS_EXPIRED");
      // 토큰을 줄 때마다 지금의 동의를 봅니다. 방을 만든 뒤 동의를 거둔 대상자에게는 영상 토큰을 만들지 않습니다.
      const isVideo = room.isVideoEnabled && liveKit !== null && incident.liveVideoConsentedAt !== null;

      return withEmergencyAudit({
        audit,
        logger,
        entry: {
          action: "INCIDENT_LIVE_VIEWED",
          actor: { type: "USER", id: actor.userId },
          targetId: incident.id,
          traceId,
          detail: { phase: "TOKEN_ISSUED", channel: isVideo ? "SKELETON_AND_VIDEO" : "SKELETON", expiresAt: room.expiresAt.toISOString() },
        },
        timeoutMs: auditPolicy.timeoutMs,
        authorize: () => authorizeViewer(db, actor, incident),
        run: async () => {
          const wsTicket = await tickets.issue({ userId: actor.userId, incidentId: incident.id }, Math.min(config.live.ws_ticket_ttl_sec, remainingSec));
          const video =
            isVideo && liveKit
              ? {
                  url: liveKit.publicUrl,
                  roomName: room.roomName,
                  // 시청 토큰: 구독만. 송출·데이터 송신은 막습니다(인프라 3.20.4). 유효시간은 남은 열람 시간 이하입니다.
                  token: signLiveKitToken(liveKit, {
                    identity: viewerIdentity(actor.userId),
                    ttlSec: remainingSec,
                    grant: { room: room.roomName, roomJoin: true, canSubscribe: true, canPublish: false, canPublishData: false },
                    nowSec: nowSec(),
                  }),
                }
              : null;
          return { expiresAt: room.expiresAt.toISOString(), skeleton: { wsTicket }, video };
        },
        onFallback: deps.onAuditFallback,
      });
    },

    /**
     * `POST /incidents/{incidentId}/live-extensions` — 1·2차 담당자만(보호자는 라우터가 403), 사건이 진행 중이고 열람 시간이 남아 있을 때,
     * 사건당 `live_extend_max_count`번까지. 안 되면 409 `LIVE_EXTEND_NOT_ALLOWED`. 연장·만료 메시지·감사 로그는 한 트랜잭션입니다.
     */
    async extend(actor: LiveActor, incidentId: string, traceId: string): Promise<LiveExtensionResponse> {
      const result = await outbox.transaction(async (ctx) => {
        // 사건 행을 잠가 사건 종료(조치)와 연장이 엇갈리지 않게 합니다.
        const incident = await repo.findLiveIncident(ctx.tx, incidentId, { lock: true });
        if (!incident) throw notFound();
        if (actor.role !== "CARE_WORKER" && actor.role !== "SOCIAL_WORKER") throw appErrorOf("AUTH_ROLE_FORBIDDEN");
        await assertRecipientAccess(ctx.tx, actor, incident.recipientId, { alertAssigneeOnly: true });
        if (!isOpenStatus(incident.status)) throw appErrorOf("LIVE_EXTEND_NOT_ALLOWED");
        const now = await repo.dbNow(ctx.tx);
        const room = await ensureRoom(ctx, incident, now, traceId);
        if (!isRoomOpen(room, now) || room.extendCount >= config.incident.live_extend_max_count) {
          throw appErrorOf("LIVE_EXTEND_NOT_ALLOWED");
        }
        const expiresAt = new Date(now.getTime() + ttlMs);
        if (!(await repo.extendRoom(ctx.tx, { liveRoomId: room.id, expectedExtendCount: room.extendCount, expiresAt }))) {
          throw appErrorOf("LIVE_EXTEND_NOT_ALLOWED");
        }
        await scheduleExpiry(ctx, { id: room.id, incidentId: incident.id, expiresAt }, now, traceId);
        const extendCount = room.extendCount + 1;
        await createAuditLog({ store: createAuditStore(ctx.tx) }).record({
          action: "INCIDENT_LIVE_EXTENDED",
          actor: { type: "USER", id: actor.userId },
          targetId: incident.id,
          result: "SUCCESS",
          detail: { extendCount, extendMin: config.incident.live_link_ttl_min, expiresAt: expiresAt.toISOString() },
          traceId,
        });
        return { incident, now, response: { expiresAt: expiresAt.toISOString(), extendCount } };
      });
      await deps.incidentUpdated?.({
        incidentId: result.incident.id,
        recipientId: result.incident.recipientId,
        status: result.incident.status,
        step: result.incident.currentStep === 1 || result.incident.currentStep === 2 ? result.incident.currentStep : null,
        isNew: false,
        updatedAt: result.now,
        traceId,
      });
      return result.response;
    },

    /** WebSocket `SUBSCRIBE` 때: 지금 이 사건의 열람이 열려 있는지(DB 시각). 사건이 끝났으면 거짓입니다. */
    async isLiveOpen(incidentId: string): Promise<boolean> {
      const incident = await repo.findLiveIncident(db, incidentId);
      if (!incident || !isOpenStatus(incident.status)) return false;
      const [room, now] = await Promise.all([repo.findRoomByIncident(db, incidentId), repo.dbNow(db)]);
      return isRoomOpen(room, now);
    },

    /** 스켈레톤 구독이 끝남(구독 해제·열람 종료·연결 끊김) → 본 시간을 감사 로그에. 던지지 않습니다. */
    async recordSkeletonViewEnded(input: { userId: string; incidentId: string; startedAt: Date; endedAt: Date; traceId: string }): Promise<void> {
      const durationSec = Math.max(0, Math.round((input.endedAt.getTime() - input.startedAt.getTime()) / 1000));
      try {
        await audit.record({
          action: "INCIDENT_LIVE_VIEWED",
          actor: { type: "USER", id: input.userId },
          targetId: input.incidentId,
          result: "SUCCESS",
          detail: { phase: "ENDED", channel: "SKELETON", startedAt: input.startedAt.toISOString(), durationSec },
          occurredAt: input.endedAt,
          traceId: input.traceId,
        });
      } catch (error) {
        logger.error("실시간 열람 종료를 감사 로그에 남기지 못함", { traceId: input.traceId, incidentId: input.incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
      }
    },

    /**
     * `POST /webhooks/livekit` — 서명이 틀리면 false(라우터가 401). 시청자(`viewer:`)의 입장·퇴장만 감사 로그에 남기고 나머지 이벤트는 받기만 합니다.
     * 같은 webhook이 다시 와도 이벤트 ID로 한 줄만 남습니다.
     */
    async handleWebhook(rawBody: string, authorization: string | undefined, traceId: string): Promise<boolean> {
      if (!liveKit || !verifyLiveKitWebhook(liveKit, rawBody, authorization, nowSec())) {
        return false;
      }
      let parsed: z.infer<typeof WebhookEvent>;
      try {
        const result = WebhookEvent.safeParse(JSON.parse(rawBody));
        if (!result.success) return true;
        parsed = result.data;
      } catch {
        return true;
      }
      if ((parsed.event !== "participant_joined" && parsed.event !== "participant_left") || !parsed.room || !parsed.participant) {
        return true;
      }
      const userId = userIdOfIdentity(parsed.participant.identity);
      const room = userId ? await repo.findRoomByName(db, parsed.room.name) : null;
      if (!userId || !room) {
        return true;
      }
      const at = parsed.createdAt ? new Date(parsed.createdAt * 1000) : new Date();
      const joinedAt = parsed.participant.joinedAt ? new Date(parsed.participant.joinedAt * 1000) : null;
      const isLeft = parsed.event === "participant_left";
      await audit.record({
        action: "INCIDENT_LIVE_VIEWED",
        actor: { type: "USER", id: userId },
        targetId: room.incidentId,
        result: "SUCCESS",
        detail: {
          phase: isLeft ? "ENDED" : "STARTED",
          channel: "VIDEO",
          ...(isLeft && joinedAt ? { startedAt: joinedAt.toISOString(), durationSec: Math.max(0, Math.round((at.getTime() - joinedAt.getTime()) / 1000)) } : {}),
        },
        occurredAt: at,
        ...(parsed.id ? { eventId: eventIdOf(parsed.id) } : {}),
        traceId,
      });
      return true;
    },
  };
}

export type LiveService = ReturnType<typeof createLiveService>;

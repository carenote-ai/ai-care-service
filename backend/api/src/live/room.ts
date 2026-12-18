import { idempotencyKey } from "@ai-care/contracts";
import { createEnvelope, SQS_MAX_DELAY_SEC, type OutboxContext } from "@ai-care/shared/queue";
import { liveRoomNameOf } from "@ai-care/shared/realtime";
import * as repo from "./live.repository.js";

// 열람 방 행(`live_rooms`)과 만료 메시지 (명세 03 F-LIVE-01·F-LIVE-03 5번, 이슈 #182·#185).
// 열람 토큰(#182)과 감지 기기 송출 지시(#185)가 같은 함수로 방 행을 만듭니다. 그래서 아무도 열람하지 않아도
// 송출이 시작된 사건은 방 행과 만료 메시지(`LINK_EXPIRE`·`LIVE_ROOM_CLOSE`)가 있어, 열람 시간이 끝나면 API가 방을 닫습니다.

/** 만료 지연 메시지 두 개를 같은 트랜잭션에 넣습니다. 지연은 DB 시각으로 잰 남은 시간입니다. */
export async function scheduleLiveExpiry(ctx: OutboxContext, room: { id: string; incidentId: string; expiresAt: Date }, now: Date, traceId: string): Promise<void> {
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
export async function ensureLiveRoom(
  ctx: OutboxContext,
  input: { incident: repo.LiveIncident; now: Date; traceId: string; ttlMs: number; isVideoEnabled: boolean },
): Promise<repo.LiveRoom | null> {
  const { incident, now, traceId, ttlMs } = input;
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
    isVideoEnabled: input.isVideoEnabled,
  });
  if (!created) {
    // 다른 요청이 먼저 만들었습니다. 그쪽이 만료 메시지를 넣었습니다.
    return repo.findRoomByIncident(ctx.tx, incident.id);
  }
  await scheduleLiveExpiry(ctx, created, now, traceId);
  return created;
}

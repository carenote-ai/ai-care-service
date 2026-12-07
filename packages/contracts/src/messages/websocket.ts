// WebSocket 메시지 (규약 7장, 명세 6장 5). 주소 `wss://<도메인>/api/v1/realtime`.
// 연결 뒤 5초 안에 첫 메시지로 `AUTH`를 보냅니다. 토큰을 주소에 넣지 않습니다.
import { z } from "zod";
import { IncidentStatus, Posture, PostureSummary } from "../enums/index.js";
import { DateTime, Uuid } from "../common.js";
import { Landmarks } from "./skeleton.js";
import { Step } from "./sqs.js";

export const WsMessageType = z.enum([
  "AUTH",
  "AUTH_RESULT",
  "PING",
  "PONG",
  "INCIDENT_MODE_START",
  "INCIDENT_MODE_STOP",
  "STREAM_START",
  "STREAM_STOP",
  "RECHECK_REQUEST",
  "SKELETON_FRAME",
  "SUBSCRIBE",
  "UNSUBSCRIBE",
  "INCIDENT_UPDATED",
  "LIVE_CLOSED",
]);
export type WsMessageType = z.infer<typeof WsMessageType>;

export const LiveClosedReason = z.enum(["TIME_OVER", "INCIDENT_CLOSED"]);
export type LiveClosedReason = z.infer<typeof LiveClosedReason>;

const empty = z.looseObject({});

export const AuthPayload = z.looseObject({ token: z.string().min(1) });
/** `reason`은 실패일 때만. 값 목록은 명세에 없어 문자열로 둡니다. */
export const AuthResultPayload = z.looseObject({ isOk: z.boolean(), reason: z.string().nullable() });
export const IncidentModePayload = z.looseObject({ incidentId: Uuid });
export const StreamStartPayload = z.looseObject({ roomName: z.string(), url: z.string(), token: z.string() });
export const StreamStopPayload = z.looseObject({ roomName: z.string() });
export const RecheckRequestPayload = z.looseObject({ incidentId: Uuid, recheckRequestId: Uuid });

/**
 * 사건 모드의 실시간 좌표. 재확인 중이면 `recheckRequestId`와 `seq`를 싣고,
 * 서버는 요청 번호·순번·받은 시각을 검사합니다(회의1202 27번, 보안 확인 전).
 * `posture`는 자세 요약 `PostureSummary`나 자세 `Posture` 값입니다. 명세 6장 5가 어느 쪽인지 정하지 않아 둘 다 받습니다.
 */
export const SkeletonFramePayload = z.looseObject({
  incidentId: Uuid,
  deviceId: Uuid,
  posture: z.union([PostureSummary, Posture]),
  lm: Landmarks.nullable(),
  recheckRequestId: Uuid.nullable(),
  seq: z.number().int().nonnegative(),
});
export type SkeletonFramePayload = z.infer<typeof SkeletonFramePayload>;

export const SubscribePayload = z.looseObject({ incidentId: Uuid, wsTicket: z.string().min(1) });

/** 개인정보를 넣지 않습니다. `isNew`가 참이면 새 사건입니다. */
export const IncidentUpdatedPayload = z.looseObject({
  incidentId: Uuid,
  status: IncidentStatus,
  step: Step.nullable(),
  isNew: z.boolean(),
  updatedAt: DateTime,
});
export type IncidentUpdatedPayload = z.infer<typeof IncidentUpdatedPayload>;

export const LiveClosedPayload = z.looseObject({ incidentId: Uuid, reason: LiveClosedReason });

const ws = <T extends WsMessageType, P extends z.ZodType>(type: T, payload: P) =>
  z.looseObject({ type: z.literal(type), ts: DateTime, traceId: z.string(), payload });

export const WsAuth = ws("AUTH", AuthPayload);
export const WsAuthResult = ws("AUTH_RESULT", AuthResultPayload);
export const WsPing = ws("PING", empty);
export const WsPong = ws("PONG", empty);
export const WsIncidentModeStart = ws("INCIDENT_MODE_START", IncidentModePayload);
export const WsIncidentModeStop = ws("INCIDENT_MODE_STOP", IncidentModePayload);
export const WsStreamStart = ws("STREAM_START", StreamStartPayload);
export const WsStreamStop = ws("STREAM_STOP", StreamStopPayload);
export const WsRecheckRequest = ws("RECHECK_REQUEST", RecheckRequestPayload);
export const WsSkeletonFrame = ws("SKELETON_FRAME", SkeletonFramePayload);
export const WsSubscribe = ws("SUBSCRIBE", SubscribePayload);
export const WsUnsubscribe = ws("UNSUBSCRIBE", SubscribePayload);
export const WsIncidentUpdated = ws("INCIDENT_UPDATED", IncidentUpdatedPayload);
export const WsLiveClosed = ws("LIVE_CLOSED", LiveClosedPayload);

export const WsMessage = z.discriminatedUnion("type", [
  WsAuth,
  WsAuthResult,
  WsPing,
  WsPong,
  WsIncidentModeStart,
  WsIncidentModeStop,
  WsStreamStart,
  WsStreamStop,
  WsRecheckRequest,
  WsSkeletonFrame,
  WsSubscribe,
  WsUnsubscribe,
  WsIncidentUpdated,
  WsLiveClosed,
]);
export type WsMessage = z.infer<typeof WsMessage>;

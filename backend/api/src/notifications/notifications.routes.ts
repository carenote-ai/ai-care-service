import { FailedNotificationListQuery, HEADERS, NotificationEventRequest, NotificationInboxQuery, Uuid, type NotificationContentResponse } from "@ai-care/contracts";
import { appErrorOf, ok, okList } from "@ai-care/shared";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { createAccessGuard, requireAuthUser, type AccessGuardDeps } from "../auth/access.js";
import { createEmergencyBandService, type EmergencyBandDeps } from "./emergency-band.service.js";
import { listFailedNotifications } from "./failed-notifications.service.js";
import { listInbox } from "./inbox.service.js";
import { getNotificationContent } from "./notifications.service.js";
import { createNotificationEventsService, type EventCaller, type NotificationEventsDeps } from "./notification-events.service.js";

// 도착·열람 보고와 로그인 전 긴급 띠 (명세 06장 3-3, 이슈 #126).
// `POST /notifications/{notificationId}/events`는 로그인 토큰(`Authorization`)이 있으면 그것으로, 없으면 본문의 `ackToken`으로 인증합니다.
// 로그인 토큰이 있는데 틀리면 `ackToken`으로 넘어가지 않고 그대로 거절합니다.
// `GET /incidents/{incidentId}/emergency-band`는 요청 헤더 `X-Ack-Token`으로만 인증합니다(주소·쿼리의 토큰은 읽지 않음, G-56).
// `GET /notifications/{notificationId}`는 받은 알림의 문구와 대상입니다(#102).
// `GET /notifications?status=FAILED`는 관리자의 발송 실패 이력입니다(F-ADM-02, `AD-062`, 이슈 #137). `status`가 없는 호출은 내 알림함입니다(F-NTF-04, `CM-050`, 이슈 #180).
//   `status=FAILED`는 관리자만, 알림함은 생활지원사·사회복지사·보호자만 부릅니다. 맞지 않는 역할은 403 `AUTH_ROLE_FORBIDDEN`입니다.

export type NotificationRoutesDeps = NotificationEventsDeps & AccessGuardDeps & Pick<EmergencyBandDeps, "db">;

const ACK_HEADER = HEADERS.ACK_TOKEN.toLowerCase();
/** 알림을 받는 역할(생활지원사·사회복지사·보호자). 대상자 폰·관리자는 이 경로로 보고하지 않습니다. */
const REPORTERS = ["CARE_WORKER", "SOCIAL_WORKER", "GUARDIAN"] as const;

/** 알림 문구는 받는 사람 본인만 읽으므로 사용자 역할이면 됩니다. */
const CONTENT_READERS = [...REPORTERS, "ADMIN"] as const;

export function notificationRoutes(deps: NotificationRoutesDeps) {
  const events = createNotificationEventsService(deps);
  const band = createEmergencyBandService({ db: deps.db, ackTokenSecret: deps.ackTokenSecret });
  const guard = createAccessGuard(deps);
  const userGuard = guard({ roles: REPORTERS });

  return async function register(instance: FastifyInstance): Promise<void> {
    const app = instance.withTypeProvider<ZodTypeProvider>();

    app.get(
      "/notifications",
      {
        schema: {
          tags: ["notifications"],
          summary:
            "status=FAILED: 관리자의 발송 실패 이력(커서, 최신순, 알림 문구 없음). status 없음: 내 알림함(커서, 최신순, 긴급·일반 channel 거르기). 본인에게 보낸 알림만, 접근이 끊긴 대상자의 알림은 뺌",
          querystring: z.union([FailedNotificationListQuery, NotificationInboxQuery.extend({ status: z.never().optional() })]),
        },
        preHandler: guard({ roles: [...REPORTERS, "ADMIN"] }),
      },
      async (request, reply) => {
        const user = requireAuthUser(request);
        const query = request.query;
        if (query.status === "FAILED") {
          const failed = await listFailedNotifications(deps.db, user, query);
          return okList(request.traceId, failed.items, failed.nextCursor);
        }
        // 목록 문구에도 대상자 성명이 들어 있을 수 있어 중간에서 저장하지 않게 합니다(`GET /notifications/{id}`와 같음).
        void reply.header("Cache-Control", "no-store");
        const inbox = await listInbox(deps.db, { userId: user.userId, role: user.role }, query);
        return okList(request.traceId, inbox.items, inbox.nextCursor);
      },
    );

    app.get(
      "/notifications/:notificationId",
      {
        schema: {
          tags: ["notifications"],
          summary: "알림 1건의 문구와 대상. 받는 사람 본인만(아니면 404). 사건 알림은 지금도 대상자에 접근할 수 있어야 함",
          params: z.object({ notificationId: Uuid }),
        },
        preHandler: guard({ roles: CONTENT_READERS }),
      },
      async (request, reply) => {
        const user = requireAuthUser(request);
        const content = await getNotificationContent(deps.db, { userId: user.userId, role: user.role }, request.params.notificationId);
        // 이름이 든 문구라 중간에서 저장하지 않게 합니다.
        void reply.header("Cache-Control", "no-store");
        const data: NotificationContentResponse = {
          notificationId: content.notificationId,
          type: content.type,
          channel: content.channel,
          step: content.step,
          incidentId: content.incidentId,
          reportId: content.reportId,
          visitLogId: content.visitLogId,
          recipientId: content.recipientId,
          title: content.title,
          body: content.body,
          createdAt: content.createdAt.toISOString(),
        };
        return ok(request.traceId, data);
      },
    );

    app.post(
      "/notifications/:notificationId/events",
      {
        schema: {
          tags: ["notifications"],
          summary: "도착(DELIVERED)·열람(READ) 보고. 로그인 토큰 또는 본문의 ackToken(DELIVERED만). 응답에 사건 진행 여부. 같은 보고는 처음 시각만 남김",
          params: z.object({ notificationId: Uuid }),
          body: NotificationEventRequest,
        },
        preHandler: async (request) => {
          if (request.headers.authorization !== undefined) {
            await userGuard(request);
          }
        },
      },
      async (request) => {
        let caller: EventCaller;
        if (request.authUser) {
          const user = requireAuthUser(request);
          caller = { kind: "USER", userId: user.userId, role: user.role };
        } else if (request.body.ackToken !== undefined) {
          caller = { kind: "ACK_TOKEN", token: request.body.ackToken };
        } else {
          throw appErrorOf("AUTH_TOKEN_INVALID");
        }
        return ok(request.traceId, await events.report(caller, request.params.notificationId, request.body, request.traceId));
      },
    );

    app.get(
      "/incidents/:incidentId/emergency-band",
      {
        schema: {
          tags: ["notifications"],
          summary: "로그인 전 긴급 띠: 가린 이름과 사건 시각만. 헤더 X-Ack-Token으로 인증하고 진행 중인 사건일 때만 답함(끝났으면 409 INCIDENT_ALREADY_CLOSED). 보안 확인 전",
          params: z.object({ incidentId: Uuid }),
        },
      },
      async (request, reply) => {
        const header = request.headers[ACK_HEADER];
        const token = typeof header === "string" ? header : undefined;
        if (token === undefined || token.length === 0) {
          throw appErrorOf("AUTH_TOKEN_INVALID");
        }
        const data = await band.get(request.params.incidentId, token);
        // 이름이 든 응답이라 중간에서 저장하지 않게 합니다.
        void reply.header("Cache-Control", "no-store");
        return ok(request.traceId, data);
      },
    );
  };
}

import type { NotificationEventRequest, NotificationEventResponse, NotificationEventStatus, NotificationStatus, Role, Step } from "@ai-care/contracts";
import { appErrorOf, notFound, type DetectionConfig, type Logger } from "@ai-care/shared";
import { schema } from "@ai-care/shared/db";
import { registerActionTimer } from "@ai-care/shared/escalation";
import { matchesStoredAckTokenHash, openAckToken } from "@ai-care/shared/notification";
import type { Outbox } from "@ai-care/shared/queue";
import type { NotifyIncidentUpdated } from "@ai-care/shared/realtime";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { isOpenStatus } from "../incidents/incident-access.js";

// 도착·열람 보고 (명세 03 F-NTF-03, 06장 3-3, 이슈 #126). 역할·소유 확인은 이 서비스 계층에서 합니다.
// - `DELIVERED`: 로그인 토큰 또는 그 알림의 `ackToken`(앱이 꺼진 상태). `READ`: 로그인 토큰만.
// - 같은 상태의 보고는 처음 시각만 남기고(`notification_events`의 (알림, 상태) 유일 키), 알림 상태는 뒤로 가지 않습니다.
// - 현재 단계 담당자의 `READ`면 열람 기록과 조치 타이머 등록(#103의 `registerActionTimer`)을 한 트랜잭션에 저장합니다.
//   열람만 기록되고 타이머가 빠지면 체인이 멈추기 때문입니다. 보호자·다른 사람·이미 넘어간 단계의 열람은 기록만 합니다.

const { incidents, notificationEvents, notifications } = schema;

export type EventCaller =
  | { kind: "USER"; userId: string; role: Role }
  /** 푸시에 실린 토큰. 원문은 이 호출 안에서만 쓰고 저장·기록하지 않습니다. */
  | { kind: "ACK_TOKEN"; token: string };

export interface NotificationEventsDeps {
  outbox: Pick<Outbox, "transaction">;
  config: Pick<DetectionConfig, "alert">;
  /** `ackToken` 서명 키(로그인 서명 키와 같은 비밀값) */
  ackTokenSecret: string;
  logger: Logger;
  /** 조치 타이머가 등록돼 사건의 다음 동작이 바뀌면 커밋 뒤에 열린 화면에 `INCIDENT_UPDATED`를 보냅니다(#101). 생략하면 보내지 않습니다. */
  incidentUpdated?: NotifyIncidentUpdated;
}

/**
 * 이 상태로 올릴 수 있는 지금의 알림 상태. 순서는 `QUEUED` < `SENT` < `DELIVERED` < `READ` < `ACTED`이고 뒤로 가지 않습니다.
 * `FAILED`(발송 실패로 기록)에서도 올립니다: 앱이 보고했다면 실제로 도착했거나 열었다는 뜻이기 때문입니다.
 */
const CAN_ADVANCE_FROM: Record<NotificationEventStatus, readonly NotificationStatus[]> = {
  DELIVERED: ["QUEUED", "SENT", "FAILED"],
  READ: ["QUEUED", "SENT", "DELIVERED", "FAILED"],
};

const INVALID_TOKEN = () => appErrorOf("AUTH_TOKEN_INVALID");

export function createNotificationEventsService(deps: NotificationEventsDeps) {
  const { outbox, config, logger } = deps;

  return {
    async report(caller: EventCaller, notificationId: string, body: NotificationEventRequest, traceId: string): Promise<NotificationEventResponse> {
      if (caller.kind === "ACK_TOKEN") {
        // 토큰으로는 그 알림의 `DELIVERED`만 보고할 수 있습니다. 모양·서명·알림 ID가 맞지 않으면 이유를 가리지 않고 같은 오류입니다.
        const opened = openAckToken(deps.ackTokenSecret, caller.token);
        if (!opened.ok || opened.notificationId !== notificationId) {
          throw INVALID_TOKEN();
        }
        if (body.status !== "DELIVERED") {
          throw appErrorOf("AUTH_ROLE_FORBIDDEN");
        }
      } else if (!z.uuid().safeParse(notificationId).success) {
        throw notFound();
      }

      const outcome = await outbox.transaction(async (ctx) => {
        const { tx } = ctx;
        // 잠금 순서는 사건 → 알림입니다(#304). 열람은 뒤에서 조치 타이머를 등록하며 사건 행을 잠그는데, 조치 저장은 사건 행을 먼저 잠그고
        // 같은 사람의 알림을 `ACTED`로 바꿉니다. 알림을 먼저 잠그면 두 요청이 서로를 기다려 한쪽이 교착(`40P01`)으로 끊깁니다.
        // 그래서 열람이면 알림의 사건을 잠그지 않고 먼저 읽어(알림의 사건·받는 사람은 만든 뒤 바뀌지 않음) 사건 행부터 잠급니다.
        // 남의 알림이면 잠그지 않고 아래에서 404로 끝냅니다. 도착 보고와 사건이 없는 알림은 사건을 잠그지 않으므로 순서가 그대로입니다.
        if (body.status === "READ" && caller.kind === "USER") {
          const [target] = await tx
            .select({ incidentId: notifications.incidentId, userId: notifications.userId })
            .from(notifications)
            .where(eq(notifications.id, notificationId))
            .limit(1);
          if (target?.incidentId && target.userId === caller.userId) {
            await tx.select({ id: incidents.id }).from(incidents).where(eq(incidents.id, target.incidentId)).for("update");
          }
        }
        // 같은 알림의 보고가 겹쳐도 차례로 처리되게 알림 행을 잠급니다(처음 시각만 남기고, 상태가 뒤로 가지 않게).
        const [note] = await tx.select().from(notifications).where(eq(notifications.id, notificationId)).for("update");
        if (caller.kind === "ACK_TOKEN") {
          if (!note || !matchesStoredAckTokenHash(caller.token, note.ackTokenHash)) {
            throw INVALID_TOKEN();
          }
        } else if (!note || note.userId !== caller.userId) {
          // 남의 알림이 있는지 알려 주지 않으려고 없는 알림과 같은 응답을 씁니다.
          throw notFound();
        }

        // 같은 상태는 처음 시각만 남깁니다. `DELIVERED` 없이 `READ`가 먼저 와도 `READ`만 기록합니다(01장 4-2).
        const [inserted] = await tx
          .insert(notificationEvents)
          .values({ notificationId, status: body.status, occurredAt: new Date(body.occurredAt), source: "APP" })
          .onConflictDoNothing()
          .returning({ id: notificationEvents.id });
        // 조건부 업데이트: 이미 더 앞선 상태면 바꾸지 않습니다(`READ` 뒤에 늦게 온 `DELIVERED`).
        await tx
          .update(notifications)
          .set({ status: body.status })
          .where(and(eq(notifications.id, notificationId), inArray(notifications.status, [...CAN_ADVANCE_FROM[body.status]])));

        // 열람이면 조치 타이머 등록을 같은 트랜잭션에서 시도합니다. 다시 보낸 열람은 이미 등록돼 있어 아무것도 바꾸지 않습니다.
        const timer = body.status === "READ" ? await registerActionTimer(ctx, config.alert, { notificationId }) : null;

        const [incident] =
          note.incidentId === null
            ? []
            : await tx
                .select({ id: incidents.id, recipientId: incidents.recipientId, status: incidents.status, currentStep: incidents.currentStep, updatedAt: incidents.updatedAt })
                .from(incidents)
                .where(eq(incidents.id, note.incidentId))
                .limit(1);
        return { incident, timer, isFirst: inserted !== undefined };
      });

      logger.info("도착·열람 보고를 기록", {
        traceId,
        notificationId,
        status: body.status,
        isFirstReport: outcome.isFirst,
        ...(outcome.incident ? { incidentId: outcome.incident.id } : {}),
        ...(outcome.timer ? { actionTimer: outcome.timer.kind } : {}),
      });

      if (outcome.timer?.kind === "REGISTERED" && outcome.incident) {
        const { incident } = outcome;
        // 커밋된 뒤에만 보냅니다. 보내지 못해도 보고는 이미 저장됐으므로 던지지 않습니다(notifier가 던지지 않음).
        await deps.incidentUpdated?.({
          incidentId: incident.id,
          recipientId: incident.recipientId,
          status: incident.status,
          step: incident.currentStep === 1 || incident.currentStep === 2 ? (incident.currentStep as Step) : null,
          isNew: false,
          updatedAt: incident.updatedAt,
          traceId,
        });
      }

      return {
        notificationId,
        status: body.status,
        incident: outcome.incident ? { id: outcome.incident.id, isActive: isOpenStatus(outcome.incident.status) } : null,
      };
    },
  };
}

export type NotificationEventsService = ReturnType<typeof createNotificationEventsService>;

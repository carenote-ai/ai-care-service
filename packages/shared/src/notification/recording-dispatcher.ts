import type { Step } from "@ai-care/contracts";
import { eq } from "drizzle-orm";
import { incidents } from "../db/schema/index.js";
import type { Logger } from "../logger.js";
import type { OutboxDatabase } from "../queue/outbox.js";
import type { NotifyIncidentUpdated } from "../realtime/incident-updated.js";
import type { DispatchResult, NotificationDispatcher } from "./dispatcher.js";

// 중간발표용 발송기 (#150 "데모용으로 대신하는 선행": #98 FCM 발송이 없어서 FCM 대신 알림을 기록하고 WebSocket `INCIDENT_UPDATED`로 앱에 알립니다).
// - 기록: 알림 행(`notifications`)은 사건을 만드는 트랜잭션(#100)이 이미 만들었고, 이 발송기가 "받았다"고 답하면 워커가 `SENT`와 중복 방지 키를 저장합니다.
// - 실시간 알림: 사건의 지금 상태를 읽어 `INCIDENT_UPDATED`를 냅니다(`isNew`는 거짓, 새 사건 알림은 #100이 이미 냈습니다). 받을 사람은 각 API 서버가 연결마다 권한을 확인해 정합니다.
// 12/10 통합 뒤에는 #98의 FCM 발송 함수로 바꿉니다. 알림 ID·사건 ID·단계·상태·시각 말고는 아무것도 싣지 않습니다.

export interface RecordingDispatcherDeps {
  db: Pick<OutboxDatabase, "select">;
  notifyIncidentUpdated: NotifyIncidentUpdated;
  logger: Logger;
  now?: () => Date;
}

export function createRecordingDispatcher(deps: RecordingDispatcherDeps): NotificationDispatcher {
  const { db, notifyIncidentUpdated, logger } = deps;
  const now = deps.now ?? (() => new Date());
  return {
    async dispatch(request): Promise<DispatchResult> {
      if (request.incidentId !== null) {
        const [incident] = await db
          .select({ recipientId: incidents.recipientId, status: incidents.status, currentStep: incidents.currentStep, updatedAt: incidents.updatedAt })
          .from(incidents)
          .where(eq(incidents.id, request.incidentId))
          .limit(1);
        if (!incident) {
          return { ok: false, error: "INCIDENT_NOT_FOUND" };
        }
        // 던지지 않는 함수입니다(Redis가 꺼져 있으면 로그만 남깁니다). 이 알림은 앱이 사건 화면을 다시 불러오는 신호입니다.
        await notifyIncidentUpdated({
          incidentId: request.incidentId,
          recipientId: incident.recipientId,
          status: incident.status,
          step: (incident.currentStep as Step | null) ?? null,
          isNew: false,
          updatedAt: incident.updatedAt,
          traceId: request.traceId,
        });
      }
      logger.info("알림을 기록하고 실시간으로 알림", {
        notificationId: request.notificationId,
        type: request.type,
        channel: request.channel,
        target: request.target,
        ...(request.step !== null ? { step: request.step } : {}),
        ...(request.incidentId !== null ? { incidentId: request.incidentId } : {}),
        traceId: request.traceId,
      });
      return { ok: true, acceptedAt: now() };
    },
  };
}

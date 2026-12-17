import type {
  HelpRequestCancellationResponse,
  HelpRequestRequest,
  HelpRequestResponse,
  IncidentStatus,
  SelfCheckRequest,
  SelfCheckResponse,
  Step,
} from "@ai-care/contracts";
import { appErrorOf, notFound, type DetectionConfig, type Logger, type SendOpsAlert } from "@ai-care/shared";
import { cancelHelpRequest, createHelpRequest, replySelfCheck, type ReportHelp119 } from "@ai-care/shared/escalation";
import type { Outbox } from "@ai-care/shared/queue";
import type { NotifyIncidentUpdated } from "@ai-care/shared/realtime";

// 도움 요청·취소·본인 확인의 답 (명세 03 F-DET-05, F-INC-12, 06장 3-2, 이슈 #170).
// 대상자 폰(F-AUTH-11)만 부릅니다. 대상자 폰 토큰 확인은 #169가 만들기 전까지 부르는 쪽이 넘깁니다(`RecipientDeviceVerifier`).
// 로그에는 ID·코드만 남깁니다.

/** 대상자 폰 토큰으로 확인한 폰. 토큰 확인은 #169(`recipient_devices`)의 몫입니다. */
export interface RecipientPhone {
  recipientDeviceId: string;
  recipientId: string;
}

export interface HelpRequestsDeps {
  outbox: Outbox;
  config: DetectionConfig;
  logger: Logger;
  sendOpsAlert: SendOpsAlert;
  /** 119 접수 공통 함수(#104)를 사유 `HELP_REQUEST`로 부르는 함수(`createEmergencyCallAdapters`의 `reportHelp119`). */
  reportHelp119: ReportHelp119;
  incidentUpdated?: NotifyIncidentUpdated;
  /** 닫은 뒤 확인(본인 확인 "괜찮아요")의 관찰을 시작할 때 사건 모드를 다시 켭니다. 생략하면 보내지 않습니다. */
  startIncidentMode?: (input: { incidentId: string; recipientId: string; traceId: string }) => Promise<void>;
}

const stepOf = (value: number | null): Step | null => (value === 1 || value === 2 ? value : null);

export function createHelpRequestsService(deps: HelpRequestsDeps) {
  const { outbox, config, logger } = deps;

  async function runAfterCommit(fn: (() => Promise<void>) | null | undefined, traceId: string, incidentId: string | null): Promise<void> {
    if (!fn) {
      return;
    }
    try {
      await fn();
    } catch (error) {
      logger.error("도움 요청 뒤처리 실패", { traceId, ...(incidentId ? { incidentId } : {}), reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  }

  async function announce(input: { incidentId: string; recipientId: string; status: IncidentStatus; step: Step | null; isNew: boolean; at: Date; traceId: string }): Promise<void> {
    await deps.incidentUpdated?.({ incidentId: input.incidentId, recipientId: input.recipientId, status: input.status, step: input.step, isNew: input.isNew, updatedAt: input.at, traceId: input.traceId });
  }

  return {
    /**
     * 도움 요청. 새 사건이면 201, 진행 중인 사건에 기록했으면 200입니다. 같은 `clientRequestId`면 처음 결과를 돌려줍니다.
     * 1시간 상한을 넘으면 429 `HELP_REQUEST_LIMITED`이고 사건을 만들지 않습니다(보안 이벤트·1차·운영 알림은 남김).
     */
    async create(phone: RecipientPhone, body: HelpRequestRequest, traceId: string): Promise<{ statusCode: 200 | 201; data: HelpRequestResponse }> {
      const result = await outbox.transaction((ctx) =>
        createHelpRequest(
          ctx,
          { config, logger, sendOpsAlert: deps.sendOpsAlert, reportHelp119: deps.reportHelp119 },
          { recipientId: phone.recipientId, recipientDeviceId: phone.recipientDeviceId, clientRequestId: body.clientRequestId, traceId },
        ),
      );
      switch (result.kind) {
        case "LIMITED":
          await runAfterCommit(result.afterCommit, traceId, null);
          throw appErrorOf("HELP_REQUEST_LIMITED");
        case "REPLAY":
          return {
            statusCode: result.isMerged ? 200 : 201,
            data: { incidentId: result.incidentId, status: result.status, isMerged: result.isMerged, cancelDeadlineAt: result.cancelDeadlineAt?.toISOString() ?? null },
          };
        case "CREATED":
          await announce({ incidentId: result.incidentId, recipientId: result.recipientId, status: result.status, step: null, isNew: true, at: result.now, traceId: result.traceId });
          return { statusCode: 201, data: { incidentId: result.incidentId, status: result.status, isMerged: false, cancelDeadlineAt: result.cancelDeadlineAt.toISOString() } };
        case "MERGED":
          await announce({ incidentId: result.incidentId, recipientId: result.recipientId, status: result.status, step: null, isNew: false, at: result.now, traceId: result.traceId });
          await runAfterCommit(result.afterCommit, result.traceId, result.incidentId);
          return { statusCode: 200, data: { incidentId: result.incidentId, status: result.status, isMerged: true, cancelDeadlineAt: null } };
      }
    },

    /** 취소 유예 안의 취소. 지났거나 이미 119 접수가 시작됐으면 409 `HELP_REQUEST_NOT_CANCELLABLE`, 그 폰의 대상자 사건이 아니면 404입니다. */
    async cancel(phone: RecipientPhone, incidentId: string): Promise<HelpRequestCancellationResponse> {
      const result = await outbox.transaction((ctx) => cancelHelpRequest(ctx, { config, logger }, { incidentId, recipientId: phone.recipientId }));
      switch (result.kind) {
        case "NOT_FOUND":
          throw notFound();
        case "NOT_CANCELLABLE":
          throw appErrorOf("HELP_REQUEST_NOT_CANCELLABLE", { status: result.status });
        case "ALREADY_CANCELLED":
          return { incidentId, status: result.incident.status, closeMethod: "SELF_CONFIRM" };
        case "CANCELLED":
          await announce({ incidentId, recipientId: phone.recipientId, status: "DISMISSED", step: null, isNew: false, at: result.now, traceId: result.incident.traceId });
          return { incidentId, status: "DISMISSED", closeMethod: "SELF_CONFIRM" };
      }
    },

    /** 본인 확인의 답. 그 폰의 대상자 사건이 아니면 404, 끝났거나 낙상 사건이 아니거나 다른 답을 이미 남겼으면 409 `INCIDENT_CHECK_NOT_PENDING`입니다. */
    async selfCheck(phone: RecipientPhone, incidentId: string, body: SelfCheckRequest, traceId: string): Promise<SelfCheckResponse> {
      const result = await outbox.transaction((ctx) =>
        replySelfCheck(
          ctx,
          { alert: config.alert, logger, reportHelp119: deps.reportHelp119 },
          { incidentId, recipientId: phone.recipientId, recipientDeviceId: phone.recipientDeviceId, reply: body.reply },
        ),
      );
      switch (result.kind) {
        case "NOT_FOUND":
          throw notFound();
        case "NOT_PENDING":
          throw appErrorOf("INCIDENT_CHECK_NOT_PENDING", { status: result.status });
        case "REPLAY":
          return { incidentId, status: result.status, reply: body.reply, repliedAt: result.repliedAt.toISOString() };
        case "ACCEPTED": {
          const { incident } = result;
          logger.info("본인 확인의 답을 저장함", { traceId, incidentId, reply: body.reply });
          await announce({ incidentId, recipientId: incident.recipientId, status: result.status, step: stepOf(incident.currentStep), isNew: false, at: result.repliedAt, traceId: incident.traceId });
          await runAfterCommit(result.afterCommit, incident.traceId, incidentId);
          if (body.reply === "OK") {
            // 닫은 뒤 확인(#135)의 관찰을 시작합니다(F-INC-07 1번).
            await runAfterCommit(
              deps.startIncidentMode ? () => deps.startIncidentMode!({ incidentId, recipientId: incident.recipientId, traceId: incident.traceId }) : null,
              incident.traceId,
              incidentId,
            );
          }
          return { incidentId, status: result.status, reply: body.reply, repliedAt: result.repliedAt.toISOString() };
        }
      }
    },
  };
}

export type HelpRequestsService = ReturnType<typeof createHelpRequestsService>;

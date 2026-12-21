import { randomUUID } from "node:crypto";
import type { IncidentReopeningResponse, IncidentStatus, Role, Step } from "@ai-care/contracts";
import { appErrorOf, notFound, type DetectionConfig, type Logger, type SendOpsAlert } from "@ai-care/shared";
import type { schema } from "@ai-care/shared/db";
import { absenceOpsAlert, readTimerDueAt, requestFirstStep } from "@ai-care/shared/escalation";
import { insertWithDisplayNo, lockRecipientIncidents, recordIncidentEvent } from "@ai-care/shared/incident";
import type { Outbox } from "@ai-care/shared/queue";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { IncidentRealtimeHooks } from "../realtime/hooks.js";
import { computeAccess, type AccessConfig, type ActionFact } from "./incident-access.js";
import * as repo from "./incidents.repository.js";
import * as reopenRepo from "./reopenings.repository.js";

// 오탐으로 끝낸 사건 다시 열기 `POST /incidents/{incidentId}/reopenings` (명세 03 F-INC-09, 부록 B 202·203번, 이슈 #179).
// 역할은 라우터가, 1·2차 배정 확인은 이 서비스가 합니다.
//
// 끝난 사건은 되살리지 않습니다. 원래 사건은 `DISMISSED` 그대로 두고, 같은 감지 정보(기기, 감지 시각, 의심 점수, 특징값, 테스트 표시)로 새 사건을 만들어
// 체인을 1차부터 다시 시작합니다. 새 사건의 `source_event_id`는 새 ID이고, `reopened_from_id`에 원래 사건을 적고, 직전 10초 좌표를 복사합니다.
// 원래 사건의 결과 분류는 "기타"로 바꾸고 사건 이력 `REOPENED`를 남깁니다.
//
// 한 트랜잭션: 대상자 잠금 → 원래 사건 행 잠금 → 배정·시간·상태 확인 → 진행 중 사건 확인 → 새 사건(표시 번호 날짜 잠금) → 좌표 복사
// → 원래 사건 결과 분류(조건부 업데이트) → 사건 이력 → 1차 알림·보호자 알림·확인 타이머(아웃박스). 잠금 순서는 사건을 만드는 다른 경로와 같습니다
// (대상자 잠금 → 사건 행 → 날짜 잠금, `lockRecipientIncidents`). 커밋 뒤 두 사건의 `INCIDENT_UPDATED`와 새 사건의 사건 모드 시작을 보냅니다.
// 로그·사건 이력에는 ID·코드만 남깁니다.

export interface ReopeningsDeps {
  db: NodePgDatabase<typeof schema>;
  outbox: Outbox;
  config: DetectionConfig;
  logger: Logger;
  /** 커밋 뒤 실시간 알림(#101). 없으면 알리지 않습니다(DB만 도는 시험). */
  realtime?: Pick<IncidentRealtimeHooks, "incidentUpdated" | "incidentCreated">;
  /** 1·2차 담당자가 모두 부재일 때 커밋 뒤 운영 알림(F-RCP-06, #194). 없으면 로그만 남깁니다(DB만 도는 시험). */
  sendOpsAlert?: SendOpsAlert;
}

export interface ReopeningActor {
  userId: string;
  role: Role;
}

/** 409 `INCIDENT_REOPEN_NOT_ALLOWED`의 사유. 응답에는 싣지 않고 로그에만 남깁니다(명세 1장 9는 코드만 정함). */
type RefuseReason = "NOT_FALSE_ALARM" | "WINDOW_PASSED" | "ALREADY_REOPENED" | "OPEN_INCIDENT_EXISTS" | "NO_SOURCE_DEVICE";

class ReopenRefused extends Error {
  constructor(readonly reason: RefuseReason) {
    super(reason);
  }
}

const accessConfigOf = (config: DetectionConfig): AccessConfig => ({
  contactViewAfterCloseMin: config.incident.contact_view_after_close_min,
  contactViewExtendMin: config.incident.contact_view_extend_min,
  contactViewExtendMaxCount: config.incident.contact_view_extend_max_count,
  reopenWindowMin: config.incident.reopen_window_min,
});

const factOf = (action: repo.ActionRow): ActionFact => ({ userId: action.userId, actionType: action.actionType, actedAt: action.actedAt });

export function createReopeningsService(deps: ReopeningsDeps) {
  const { outbox, config, logger } = deps;
  const accessConfig = accessConfigOf(config);

  type Committed = {
    response: IncidentReopeningResponse;
    recipientId: string;
    sourceDeviceId: string;
    originalStatus: IncidentStatus;
    newStatus: IncidentStatus;
    newStep: Step;
    at: Date;
    /** 1·2차 담당자가 모두 부재라 커밋 뒤 운영에 알립니다(F-RCP-06). */
    isAllAbsent: boolean;
  };

  async function announce(committed: Committed, traceId: string): Promise<void> {
    const hooks = deps.realtime;
    if (!hooks) {
      return;
    }
    // 훅은 던지지 않지만, 실시간 알림이 실패해도 이미 커밋된 다시 열기는 그대로여야 하므로 한 번 더 막습니다.
    try {
      const { incidentId, reopenedFromId } = committed.response;
      await hooks.incidentUpdated({ incidentId, recipientId: committed.recipientId, status: committed.newStatus, step: committed.newStep, isNew: true, updatedAt: committed.at, traceId });
      await hooks.incidentCreated({ incidentId, recipientId: committed.recipientId, sourceDeviceId: committed.sourceDeviceId, traceId });
      // 원래 사건은 상태가 그대로지만 결과 분류와 연결이 바뀌어 열린 화면이 다시 읽게 합니다.
      await hooks.incidentUpdated({ incidentId: reopenedFromId, recipientId: committed.recipientId, status: committed.originalStatus, step: null, isNew: false, updatedAt: committed.at, traceId });
    } catch (error) {
      logger.error("다시 연 사건의 실시간 알림 실패", { traceId, incidentId: committed.response.incidentId, reason: error instanceof Error ? error.name : "UNKNOWN" });
    }
  }

  return {
    /**
     * 오탐으로 끝낸 사건을 새 사건으로 다시 엽니다. 반환은 응답 `data`입니다.
     * - 404: 사건 없음, 또는 이 대상자에 배정되지 않음. 403 `INCIDENT_ACTION_NOT_ALLOWED`: 배정됐지만 1·2차가 아님(관리자·보호자는 라우터가 `AUTH_ROLE_FORBIDDEN`으로 거절).
     * - 409 `INCIDENT_REOPEN_NOT_ALLOWED`: 오탐으로 끝난 사건이 아님, `incident.reopen_window_min`이 지남, 이미 다시 엶, 그 대상자에게 진행 중인 사건이 있음,
     *   사건을 만든 기기가 없음(도움 요청 사건. 1차 알림 문구의 카메라 이름이 없어 이 이슈에서 받지 않음).
     */
    async reopen(actor: ReopeningActor, incidentId: string, traceId: string): Promise<IncidentReopeningResponse> {
      const found = await repo.findIncidentDetail(deps.db, incidentId);
      if (!found) {
        throw notFound();
      }
      const recipientId = found.incident.recipientId;
      let committed: Committed;
      try {
        committed = await outbox.transaction<Committed>(async (ctx) => {
          const { tx } = ctx;
          await lockRecipientIncidents(tx, recipientId);
          const row = await repo.lockIncident(tx, incidentId);
          if (!row) {
            throw notFound();
          }
          const { incident, recipient } = row;
          // 배정 확인: 이 대상자의 1·2차만 다시 엽니다(06장 표 "1·2차"). 배정이 없는 담당자는 없는 사건과 같은 404(부록 B 27번), 알림 순서가 없는 배정은 403입니다.
          const assignment = await repo.findViewerAssignment(tx, incident.recipientId, actor.userId);
          if (!assignment) {
            throw notFound();
          }
          if (assignment.alertPriority !== 1 && assignment.alertPriority !== 2) {
            throw appErrorOf("INCIDENT_ACTION_NOT_ALLOWED", { status: incident.status });
          }

          const now = await repo.dbNow(tx);
          const actions = await repo.listActions(tx, [incident.id]);
          const latest = actions[actions.length - 1];
          if (incident.status !== "DISMISSED" || latest?.actionType !== "FALSE_ALARM") {
            throw new ReopenRefused("NOT_FALSE_ALARM");
          }
          if ((await repo.findReopenedIncidentIds(tx, [incident.id])).has(incident.id)) {
            throw new ReopenRefused("ALREADY_REOPENED");
          }
          // 시간 판단은 사건 상세의 "오탐 취소" 버튼(`myPermissions.reopenUntil`)과 같은 함수로 합니다. 시각은 DB 시각입니다.
          const access = computeAccess(
            {
              now,
              status: incident.status,
              viewerId: actor.userId,
              alertPriority: assignment.alertPriority,
              closeAction: null,
              latestAction: factOf(latest),
              contactViewUntil: incident.contactViewUntil,
              extendCount: incident.contactViewExtendCount,
              extendedBy: incident.contactViewExtendedBy,
              isReopened: false,
            },
            accessConfig,
          );
          if (access.reopenUntil === null) {
            throw new ReopenRefused("WINDOW_PASSED");
          }
          if ((await reopenRepo.findOpenIncidentId(tx, incident.recipientId)) !== null) {
            throw new ReopenRefused("OPEN_INCIDENT_EXISTS");
          }
          const sourceDeviceId = incident.sourceDeviceId;
          const cameraLabel = sourceDeviceId === null ? null : await reopenRepo.findDeviceLabel(tx, sourceDeviceId);
          if (sourceDeviceId === null || cameraLabel === null) {
            throw new ReopenRefused("NO_SOURCE_DEVICE");
          }

          // 새 사건: 같은 감지 정보, 새 이벤트 ID(기기·이벤트 ID 유일 제약), 체인은 1차부터(F-INC-09 2번, 부록 B 203번).
          // 감지 시각(`detected_at`)은 원래 사건의 값, 받은 시각(`received_at`)과 1차에 들어간 시각은 지금(DB 시각)입니다.
          const sourceEventId = randomUUID();
          const created = await insertWithDisplayNo(tx, incident.type, now, (displayNo) =>
            reopenRepo.insertIncident(tx, {
              displayNo,
              recipientId: incident.recipientId,
              type: incident.type,
              status: "NOTIFYING_1ST",
              escalationMode: "CHAIN",
              isTest: incident.isTest,
              traceId,
              sourceDeviceId,
              sourceEventId,
              detectedAt: incident.detectedAt,
              receivedAt: now,
              confirmedAt: incident.confirmedAt,
              deviceSentAt: incident.deviceSentAt,
              // 늦게 온 기록으로 다시 재확인하지 않습니다. 사람이 오탐을 취소했으므로 바로 1차부터 알립니다.
              lateBySec: null,
              score: incident.score,
              features: incident.features,
              verification: incident.verification,
              configVersion: incident.configVersion,
              currentStep: 1,
              stepEnteredAt: now,
              timerPhase: "READ",
              timerDueAt: readTimerDueAt(now, config.alert),
              reopenedFromId: incident.id,
              // 관리자 모의 낙상으로 만든 사건이면 새 사건에도 같은 표시를 둡니다. 표시 없이 사건만 남으면 실제 낙상처럼 다뤄지기 때문입니다.
              mockFallScenario: incident.mockFallScenario,
              mockFallRequestedBy: incident.mockFallRequestedBy,
            }),
          );
          // `source_device_id`는 사건을 만든 이벤트의 카메라 줄과 같아야 합니다(07장 4-4). 원래 사건의 그 줄을 새 이벤트 ID로 한 줄 둡니다.
          // 섀도 낙상 모델 결과는 기록용이라 서버가 읽지 않으므로(03 F-DET-02, 부록 B 319번) 새 줄로 옮기지 않습니다(칸은 null). 원래 사건의 줄에 그대로 남습니다.
          const sourceCamera = incident.sourceEventId === null ? null : await reopenRepo.findSourceCamera(tx, incident.id, sourceDeviceId, incident.sourceEventId);
          await reopenRepo.insertIncidentDevice(tx, {
            incidentId: created.id,
            deviceId: sourceDeviceId,
            eventId: sourceEventId,
            eventType: sourceCamera?.eventType ?? (incident.type === "LYING_LONG" ? "LYING_DETECTED" : "FALL_DETECTED"),
            detectedAt: sourceCamera?.detectedAt ?? incident.detectedAt,
          });
          const clipCount = await reopenRepo.copyClips(tx, incident.id, created.id);

          if (!(await reopenRepo.markOriginalReopened(tx, { incidentId: incident.id, by: actor.userId, at: now }))) {
            // 사건 행을 잠그고 읽은 직후라 보통 일어나지 않습니다. 일어나면 새 사건도 되돌립니다.
            throw new ReopenRefused("NOT_FALSE_ALARM");
          }
          await recordIncidentEvent(tx, {
            incidentId: incident.id,
            kind: "REOPENED",
            detail: { reopenedIncidentId: created.id, reopenedBy: actor.userId, falseAlarmActionId: latest.id },
            occurredAt: now,
          });
          const outcome = await requestFirstStep(
            ctx,
            { alert: config.alert, logger },
            {
              incidentId: created.id,
              traceId,
              recipientId: incident.recipientId,
              recipientName: recipient.name,
              isGuardianAlertEnabled: recipient.isGuardianAlertEnabled,
              cameraLabel,
              at: now,
            },
          );
          logger.info("오탐으로 끝낸 사건을 새 사건으로 다시 엶", { traceId, incidentId: created.id, reopenedFromId: incident.id, clipCount });
          return {
            response: { incidentId: created.id, reopenedFromId: incident.id },
            recipientId: incident.recipientId,
            sourceDeviceId,
            originalStatus: incident.status,
            // 1차 부재로 2차 단계로 시작했으면 그 단계로 알립니다(F-RCP-06, #194).
            newStatus: outcome.step === 2 ? "NOTIFYING_2ND" : "NOTIFYING_1ST",
            newStep: outcome.step,
            at: now,
            isAllAbsent: outcome.isAllAbsent,
          };
        });
      } catch (error) {
        if (error instanceof ReopenRefused) {
          logger.info("다시 열 수 없는 사건", { traceId, incidentId, reason: error.reason });
          throw appErrorOf("INCIDENT_REOPEN_NOT_ALLOWED");
        }
        throw error;
      }
      await announce(committed, traceId);
      if (committed.isAllAbsent && deps.sendOpsAlert) {
        await deps.sendOpsAlert(absenceOpsAlert({ id: committed.response.incidentId, traceId }));
      }
      return committed.response;
    },
  };
}

export type ReopeningsService = ReturnType<typeof createReopeningsService>;

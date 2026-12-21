import { and, eq, isNull } from "drizzle-orm";
import { createAuditLog } from "../audit/log.js";
import { createAuditStore } from "../db/audit-store.js";
import { schema } from "../db/index.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import type { OutboxContext } from "../queue/outbox.js";
import { countOnlineDevices, evaluateActivation, loadAssignmentFacts } from "./activation.js";
import { findAlertAssignees } from "./alert-assignees.js";

// 대상자 운영 중 자동 전환 (명세 02 F-RCP-02 7번, 부록 B 356번 `[제안]`, 이슈 #956).
// 다섯 지점(배정 저장, 동의일 저장, 감지 폰 heartbeat 끊김→켜짐, 1·2차 푸시 토큰 등록, 알림 권한 재개 보고)이 같은 함수를 부릅니다.
// 방향은 `PREPARING` → `ACTIVE`뿐입니다. 조건이 빠져도 되돌리지 않고, `INACTIVE`에서는 시작하지 않습니다.

const { recipients } = schema;

/** 검사를 부른 지점. 감사 로그 `detail.trigger`에 남깁니다. */
export type ActivationTrigger = "ASSIGNMENT_SAVED" | "CONSENT_SAVED" | "DEVICE_ONLINE" | "PUSH_TOKEN_REGISTERED" | "PUSH_SETTINGS_REPORTED";

export interface TryActivateInput {
  recipientId: string;
  /** 설정 `device.offline_threshold_sec` */
  offlineThresholdSec: number;
  trigger: ActivationTrigger;
  traceId: string;
}

/**
 * 호출한 쪽 트랜잭션 안에서 대상자 행을 잠그고, `PREPARING`이고 다섯 조건이 모두 맞으면 `ACTIVE`로 바꿉니다.
 * 바꾸면 감사 로그(`RECIPIENT_UPDATED`, 주체 `SYSTEM`)와 1·2차 담당자의 `RECIPIENT_ACTIVATED` 일반 푸시를 같은 트랜잭션에 만듭니다.
 * 푸시는 호출한 쪽이 커밋한 뒤 `outbox.publishNow(ctx.pendingIds)`로 보냅니다(`outbox.transaction` 안이면 자동).
 * 이미 `ACTIVE`·`INACTIVE`이거나 지워졌으면 아무것도 하지 않고 `false`입니다. 겹쳐 불려도 잠금 때문에 한 번만 바뀝니다.
 */
export async function tryActivateRecipient(ctx: OutboxContext, input: TryActivateInput): Promise<boolean> {
  const { tx } = ctx;
  const [row] = await tx
    .select({ status: recipients.status, collectionConsentedAt: recipients.collectionConsentedAt, healthConsentedAt: recipients.healthConsentedAt })
    .from(recipients)
    .where(and(eq(recipients.id, input.recipientId), isNull(recipients.deletedAt)))
    .for("update");
  if (!row || row.status !== "PREPARING") {
    return false;
  }
  const missing = evaluateActivation({
    assignments: await loadAssignmentFacts(tx, input.recipientId),
    collectionConsentedAt: row.collectionConsentedAt,
    healthConsentedAt: row.healthConsentedAt,
    onlineDeviceCount: await countOnlineDevices(tx, input.recipientId, input.offlineThresholdSec),
  });
  if (missing.length > 0) {
    return false;
  }
  await tx.update(recipients).set({ status: "ACTIVE" }).where(and(eq(recipients.id, input.recipientId), eq(recipients.status, "PREPARING")));
  await createAuditLog({ store: createAuditStore(tx) }).record({
    action: "RECIPIENT_UPDATED",
    actor: { type: "SYSTEM" },
    targetId: input.recipientId,
    result: "SUCCESS",
    detail: { changedCount: 0, statusFrom: "PREPARING", statusTo: "ACTIVE", trigger: input.trigger },
    traceId: input.traceId,
  });
  const { first, second } = await findAlertAssignees(tx, input.recipientId);
  for (const userId of new Set([first, second].filter((id): id is string => id !== null))) {
    await requestGeneralNotification(ctx, {
      userId,
      type: "RECIPIENT_ACTIVATED",
      reference: { kind: "recipient", id: input.recipientId },
      traceId: input.traceId,
    });
  }
  return true;
}

import type { QueueMessage } from "@ai-care/contracts";
import { eq } from "drizzle-orm";
import { CLOSED_INCIDENT_STATUSES, incidents } from "../db/schema/index.js";
import type { OutboxDatabase } from "./outbox.js";

/**
 * 체인의 단계 발송(`step`이 있는 `PUSH_SEND`)은 보내기 전에 사건 상태를 봅니다(명세 F-NTF-01 11번).
 * 사건이 끝났으면(`RESOLVED`·`DISMISSED`) 보내지 않고 메시지를 지우고, 진행 중이면 늦게 처리됐어도 보냅니다.
 * 10분 넘게 늦은 메시지의 처리는 #107(F-ESC-08)입니다. 이 함수는 늦은 정도를 보지 않습니다.
 * `processQueueMessage`의 `shouldProcess`에 넘깁니다.
 */
export function createChainStepGuard(db: OutboxDatabase): (message: QueueMessage) => Promise<boolean> {
  return async (message) => {
    if (message.type !== "PUSH_SEND" || message.payload.step === null || message.incidentId === null) {
      return true;
    }
    const [incident] = await db
      .select({ status: incidents.status })
      .from(incidents)
      .where(eq(incidents.id, message.incidentId))
      .limit(1);
    // 사건 행을 못 찾으면 보냅니다. 알림을 놓치는 것보다 한 번 더 가는 편이 안전합니다.
    return !incident || !(CLOSED_INCIDENT_STATUSES as readonly string[]).includes(incident.status);
  };
}

import { and, eq, inArray } from "drizzle-orm";
import * as schema from "../db/schema/index.js";
import { requestGeneralNotification } from "../queue/general-notification.js";
import type { Outbox, OutboxDatabase } from "../queue/outbox.js";
import { findAssignedSocialWorkers } from "./notify.js";

// "기록 변경" 자리 (이슈 #114 할 일 6, #116 할 일 8, 명세 04 F-VLOG-02 8번).
// 안부확인을 저장·수정·취소·확인 완료한 뒤(트랜잭션이 끝난 뒤) API가 부릅니다. 보고서를 자동으로 다시 만들지 않습니다.
// 그 날짜 일일 리포트가 검토 대기(또는 만드는 중)면 "입력이 바뀜"을 표시하고, 승인 이후면 배정 사회복지사에게 `VISIT_LOG_CHANGED`를 보냅니다.

const { reports } = schema;

export type VisitLogChangeKind = "CREATED" | "UPDATED" | "CANCELLED" | "CONFIRMED" | "SUPERSEDED";

export interface VisitLogChange {
  kind: VisitLogChangeKind;
  visitLogId: string;
  recipientId: string;
  /** 그 기록의 방문일(`YYYY-MM-DD`). 같은 날짜의 일일 리포트를 찾을 때 씁니다. */
  visitDate: string;
  /** 바꾼 사람(작성자) */
  actorUserId: string;
  traceId: string;
}

export type VisitLogChangedHook = (change: VisitLogChange) => Promise<void>;

/** 기본 구현. 아무것도 하지 않습니다(시험과 DB 없는 실행). */
export const onVisitLogChanged: VisitLogChangedHook = async () => undefined;

export function createVisitLogChangedHook(deps: { db: OutboxDatabase; outbox: Pick<Outbox, "transaction"> }): VisitLogChangedHook {
  return async (change) => {
    // 대체된 기록은 대체한 기록의 `CREATED`·`CONFIRMED`와 함께 옵니다. 알림이 두 번 가지 않게 그쪽만 봅니다.
    if (change.kind === "SUPERSEDED") {
      return;
    }
    const sameDay = and(eq(reports.type, "DAILY"), eq(reports.recipientId, change.recipientId), eq(reports.reportDate, change.visitDate));
    const marked = await deps.db
      .update(reports)
      .set({ isInputChanged: true })
      .where(and(sameDay, inArray(reports.status, ["GENERATING", "PENDING_REVIEW"])))
      .returning({ id: reports.id });
    if (marked.length > 0) {
      return;
    }
    const [approved] = await deps.db
      .select({ id: reports.id })
      .from(reports)
      .where(and(sameDay, inArray(reports.status, ["APPROVED", "DELIVERED", "DELIVERY_FAILED"])))
      .limit(1);
    if (!approved) {
      return;
    }
    await deps.outbox.transaction(async (ctx) => {
      for (const userId of await findAssignedSocialWorkers(ctx.tx, change.recipientId)) {
        await requestGeneralNotification(ctx, { userId, type: "VISIT_LOG_CHANGED", reference: { kind: "visitLog", id: change.visitLogId }, traceId: change.traceId });
      }
    });
  };
}

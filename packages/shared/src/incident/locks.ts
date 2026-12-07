import { sql } from "drizzle-orm";
import type { DbExecutor } from "../queue/outbox.js";

/**
 * 대상자 한 명의 사건 생성·병합을 한 번에 하나만 하게 잠급니다(트랜잭션 잠금, 커밋·되돌리기 때 풀림).
 * 같은 대상자의 여러 카메라가 동시에 보내도 사건이 1건이 되고 카메라가 모두 기록되게 하려는 것입니다.
 * 사건을 만드는 모든 경로(낙상 #100, 누움 #174, 도움 요청 #170)가 이 잠금을 먼저 잡고, 표시 번호의 날짜 잠금은 그 뒤에 잡습니다.
 * 이 잠금은 사건 상태를 바꾸는 다른 처리(조치·타이머)를 막지 않습니다. 병합할 사건은 이 잠금 뒤에 행 잠금(FOR UPDATE)으로 읽습니다.
 * 잠금 순서는 대상자 잠금 → 사건 행 → 날짜 잠금입니다. 사건 행을 먼저 잠근 처리가 이 잠금을 기다리면 교착이 생기므로 그렇게 쓰지 않습니다.
 */
export async function lockRecipientIncidents(tx: DbExecutor, recipientId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`incident_recipient:${recipientId}`}, 0))`);
}

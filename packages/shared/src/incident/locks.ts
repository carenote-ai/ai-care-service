import { sql } from "drizzle-orm";
import type { DbExecutor } from "../queue/outbox.js";

/**
 * 대상자 한 명의 사건 생성·병합을 한 번에 하나만 하게 잠급니다(트랜잭션 잠금, 커밋·되돌리기 때 풀림).
 * 같은 대상자의 여러 카메라가 동시에 보내도 사건이 1건이 되고 카메라가 모두 기록되게 하려는 것입니다.
 * 사건을 만드는 모든 경로(낙상 #100, 누움 #174, 도움 요청 #170)가 이 잠금을 먼저 잡고, 표시 번호의 날짜 잠금은 그 뒤에 잡습니다.
 */
export async function lockRecipientIncidents(tx: DbExecutor, recipientId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`incident_recipient:${recipientId}`}, 0))`);
}

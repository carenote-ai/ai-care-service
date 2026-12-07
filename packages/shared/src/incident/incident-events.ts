import type { IncidentEventKind } from "@ai-care/contracts";
import { sql } from "drizzle-orm";
import { sanitizeDetail } from "../audit/pii.js";
import { incidentEvents } from "../db/schema/index.js";
import type { DbExecutor } from "../queue/outbox.js";

// 사건 이력 기록 함수 (명세 03 F-INC-06의 `P0` 부분, 07장 4-4 `incident_events`, 이슈 #100 할 일 11번).
// api·worker·dlq-handler가 모두 이 함수 하나로 이력을 남기고, 상태 변경과 같은 트랜잭션에서 부릅니다.
// 사건 생성·조치·종료는 `kind`에 값이 없어 남기지 않습니다(타임라인은 #137이 다른 표에서 읽어 합침, G-53).

export interface IncidentEventInput {
  incidentId: string;
  kind: IncidentEventKind;
  /** ID·개수·코드만 넣습니다. 이름·주소·전화번호로 보이는 키나 전화번호 모양의 값은 던집니다. */
  detail?: Record<string, unknown>;
  /** 일어난 시각. 생략하면 DB 시각(`now()`, 트랜잭션 시작 시각)입니다. */
  occurredAt?: Date;
}

/** 호출한 쪽 트랜잭션 안에서 `incident_events`에 한 줄을 넣습니다. 트랜잭션이 되돌려지면 이 줄도 남지 않습니다. */
export async function recordIncidentEvent(tx: DbExecutor, input: IncidentEventInput): Promise<{ id: string }> {
  const detail = sanitizeDetail(input.detail);
  const [row] = await tx
    .insert(incidentEvents)
    .values({
      incidentId: input.incidentId,
      kind: input.kind,
      detail,
      occurredAt: input.occurredAt ?? sql`now()`,
    })
    .returning({ id: incidentEvents.id });
  if (!row) {
    throw new Error("사건 이력을 남기지 못했습니다");
  }
  return row;
}

// 운영 알림의 중복 방지. 같은 키를 "먼저 기록한" 쪽만 알림을 보냅니다. (명세 F-NTF-05, 회의1202 17번)
// 점검이 4곳(긴급 워커 2대, DLQ 처리기 2대)에서 돌아도 같은 사건의 알림이 여러 번 가지 않게 하려는 것입니다.

export interface OpsAlertDedupe {
  /** 키를 처음 기록했으면 `true`, 이미 있으면 `false`. 동시에 불러도 `true`는 하나뿐이어야 합니다. */
  claim(key: string): Promise<boolean>;
}

/** 한 프로세스 안에서만 막습니다. 로컬·시험용이고, 여러 서버에 걸친 중복은 `createPgDedupe`가 막습니다. */
export function createMemoryDedupe(): OpsAlertDedupe {
  const seen = new Set<string>();
  return {
    claim(key) {
      if (seen.has(key)) {
        return Promise.resolve(false);
      }
      seen.add(key);
      return Promise.resolve(true);
    },
  };
}

/** `pg.Pool`과 `pg.PoolClient`가 모두 맞는 최소 모양. 트랜잭션 안의 클라이언트를 넘겨도 됩니다. */
export interface Queryable {
  query(text: string, values: unknown[]): Promise<{ rowCount: number | null }>;
}

export const OPS_ALERT_MESSAGE_TYPE = "OPS_ALERT";

/**
 * 공통 중복 방지 표(`processed_messages`)에 키를 먼저 기록한 곳만 `true`입니다.
 * 키는 `OPS_ALERT:<종류>:…`로 시작하므로 큐 메시지의 키(`PUSH_SEND:…` 등)와 겹치지 않습니다.
 */
export function createPgDedupe(db: Queryable): OpsAlertDedupe {
  return {
    async claim(key) {
      const result = await db.query(
        "INSERT INTO processed_messages (idempotency_key, message_type) VALUES ($1, $2) ON CONFLICT (idempotency_key) DO NOTHING",
        [key, OPS_ALERT_MESSAGE_TYPE],
      );
      return result.rowCount === 1;
    },
  };
}

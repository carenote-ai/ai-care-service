// 사건 모드 유지 판정 (명세 03 F-DET-07 4번, F-INC-07 1번). 판정 함수는 이 하나입니다.
// 기기에 `INCIDENT_MODE_STOP`을 보낼지(서버)와 `GET /devices/{deviceId}/state`의 답이 같은 함수를 씁니다. #134(종료 후처리)도 이 함수를 부릅니다.
//
// 유지 조건 다섯 가지 가운데 하나라도 남아 있으면 유지합니다. 조건의 실제 판정은 주입받습니다.
// 체인 진행은 사건 상태로 알 수 있어 이 이슈가 구현하고, 나머지는 만드는 이슈가 따로 있습니다.
//   LIVE_VIEW(실시간 열람 시간), RESPONSE(대응 중 시간), DISPATCH_CHECK(출동 확인), CLOSE_CHECK(닫은 뒤 확인 30초)

import type { DbExecutor } from "../queue/outbox.js";

export const MODE_KEEP_CONDITIONS = ["CHAIN", "LIVE_VIEW", "RESPONSE", "DISPATCH_CHECK", "CLOSE_CHECK"] as const;
export type ModeKeepCondition = (typeof MODE_KEEP_CONDITIONS)[number];

/** 판정에 쓰는 사건의 값 */
export interface ModeKeepIncident {
  id: string;
  recipientId: string;
  status: string;
  /** 다음 동작. 닫은 뒤 확인·출동 확인(#135)의 판정에 씁니다. 모르면 생략합니다. */
  timerPhase?: string | null;
  /** 119 보류 사유. 출동 확인 끝의 보류(`DISPATCH_NO_REPLY`, #135) 판정에 씁니다. */
  callHoldReason?: string | null;
}

export interface ModeKeepConditions {
  /**
   * 조건마다 지금 남아 있는지. 시각은 서버(DB) 시각입니다.
   * 트랜잭션 안에서 부르면 `tx`를 넘깁니다. 연결을 쥔 채 같은 풀에서 하나 더 기다리면 풀이 찼을 때 서로 멈춥니다.
   */
  evaluate(incident: ModeKeepIncident, now: Date, tx?: Pick<DbExecutor, "select">): Promise<Record<ModeKeepCondition, boolean>>;
}

export interface ModeKeepDecision {
  keep: boolean;
  /** 남아 있는 조건 */
  reasons: ModeKeepCondition[];
}

export async function decideIncidentModeKeep(
  conditions: ModeKeepConditions,
  incident: ModeKeepIncident,
  now: Date,
  tx?: Pick<DbExecutor, "select">,
): Promise<ModeKeepDecision> {
  const result = await conditions.evaluate(incident, now, tx);
  const reasons = MODE_KEEP_CONDITIONS.filter((condition) => result[condition]);
  return { keep: reasons.length > 0, reasons };
}

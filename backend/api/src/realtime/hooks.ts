import type { NotifyIncidentUpdated } from "@ai-care/shared/realtime";

/**
 * 사건을 만들거나 바꾼 쪽(사건 생성 #100, 알림 #102, 타이머 #103, 조치 #108)이 커밋한 뒤에 부르는 실시간 연결점.
 * 둘 다 던지지 않습니다. 실시간 알림이 실패해도 이미 커밋된 사건 처리는 그대로여야 합니다.
 */
export interface IncidentRealtimeHooks {
  /** 사건이 새로 생겼거나 상태가 바뀜 → 그 사건을 볼 권한이 있는 연결에 `INCIDENT_UPDATED` */
  incidentUpdated: NotifyIncidentUpdated;
  /** 사건이 새로 생김 → 같은 대상자의 다른 기기에 `INCIDENT_MODE_START`(끊긴 기기는 FCM `CHECK_STATE`) */
  incidentCreated(input: { incidentId: string; recipientId: string; sourceDeviceId: string | null; traceId: string }): Promise<void>;
  /**
   * 재확인을 시작함(늦게 도착한 기록, #105) → 판정 자료에 요청 번호를 두고 대상자의 감지 기기에 `RECHECK_REQUEST`(끊긴 기기는 FCM `CHECK_STATE`).
   * 요청 번호와 재확인 타이머는 사건을 만든 트랜잭션이 이미 저장했습니다.
   */
  recheckRequested?(input: { incidentId: string; recipientId: string; requestId: string; traceId: string }): Promise<void>;
  /** 재확인을 그만둠(재확인을 기다리던 늦은 기록에 제때 온 낙상이 붙어 1차 시작, #105) → 판정 자료의 재확인 표시를 지움 */
  recheckEnded?(input: { incidentId: string; traceId: string }): Promise<void>;
}

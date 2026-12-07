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
}

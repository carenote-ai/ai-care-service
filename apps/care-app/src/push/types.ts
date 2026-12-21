import type { FcmNotificationData, NotificationType } from "@ai-care/contracts";

/**
 * 앱이 켜져 있을 때 받는 푸시(FCM 데이터 메시지)의 자리(명세 06장 6). 키는 contracts의 `FcmNotificationData`입니다.
 * 실제 수신(Android 네이티브 서비스, Capacitor 푸시 플러그인)은 #98·#124가 만들 때 이 모양을 채우고,
 * 그 전에는 mock 서버가 같은 모양으로 내보냅니다. 서버 없이는 아무것도 오지 않는 `noPush`가 기본입니다.
 */
export interface PushSource {
  subscribe(listener: (data: FcmNotificationData) => void): () => void;
  /**
   * 사용자가 시스템 알림을 눌러 앱에 들어왔을 때(이슈 #125). 앱이 꺼져 있다가 알림으로 켜진 경우도 받습니다.
   * 없는 구현(mock 서버, PC 브라우저)은 아무것도 오지 않습니다.
   */
  onNotificationTap?(listener: (tap: NotificationTap) => void): () => void;
}

/**
 * 알림을 눌러 들어올 때 앱이 받는 값. ID만 있고 이름·주소·토큰은 없습니다.
 * 사건 알림은 `incidentId`, 문서 추출 알림(`DOCUMENT_EXTRACTED`)은 `visitLogId`입니다. 추출에 실패한 문서는 `visitLogId`가 `null`입니다(명세 05장 12).
 * 입력 기반 규칙 알림(`VISIT_FLAG`, #187)은 그 기록의 `visitLogId`이고 `ST-050`을 엽니다.
 */
export type NotificationTap =
  | {
      notificationId: string;
      incidentId: string;
      /** 긴급 알림이 싣는 대상자 번호. API 서버가 꺼졌을 때 저장 목록에서 찾는 키(F-OPS-07). */
      recipientId?: string;
      /** 알림 종류(FCM 데이터의 `type`). 닫은 뒤 확인(`INCIDENT_CLOSE_CHECK`)·도착 확인(`DISPATCH_CHECK`) 알림이면 사건 화면이 답하는 버튼을 엽니다(#136). */
      notificationType?: NotificationType;
      /**
       * 묶음 알림("긴급 사건 n건", #181)을 눌렀다. 사건 화면이 아니라 긴급 창(`ST-010`)을 엽니다.
       * `notificationId`·`incidentId`는 묶인 마지막 사건의 것이고, 열람(`READ`)은 창의 카드마다 사건별 알림 ID로 보고합니다.
       */
      bundle?: true;
    }
  | { notificationId: string; type: "DOCUMENT_EXTRACTED"; visitLogId: string | null }
  | { notificationId: string; type: "VISIT_FLAG"; visitLogId: string }
  /** 감지 폰이 30분 넘게 끊겼다는 알림(`DEVICE_OFFLINE`, 사건 없음). 대상자 폰의 `RC-010`이 "카메라가 꺼졌습니다" 안내를 보입니다(#171). */
  | { notificationId: string; type: "DEVICE_OFFLINE" }
  /**
   * 사건이 없는 그 밖의 알림(보고서 승인 대기·반려·전달, 배정 변경, 계정 승인 등, 이슈 1072). 알림함에서 눌렀을 때와 같은 화면을 엽니다(명세 05장 12).
   * 네이티브가 싣지 않은 ID는 `null`이고, 그러면 그 종류의 목록이나 역할별 홈으로 갑니다.
   */
  | { notificationId: string; type: "GENERAL"; notificationType: NotificationType; reportId: string | null; visitLogId: string | null; recipientId: string | null };

export const noPush: PushSource = { subscribe: () => () => {} };

/** 라우터 상태 키. 이 값이 true인 이동이면 긴급 창(`ST-010`)을 엽니다(묶음 알림 누름, #181). `PushTapNavigator`가 싣고 `EmergencyProvider`가 읽습니다. */
export const OPEN_EMERGENCY_WINDOW = "openEmergencyWindow";

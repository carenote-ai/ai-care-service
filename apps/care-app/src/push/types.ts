import type { FcmNotificationData } from "@ai-care/contracts";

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

/** 알림을 눌러 들어올 때 앱이 받는 값. 사건 ID와 알림 ID뿐이고 이름·주소·토큰은 없습니다. */
export interface NotificationTap {
  notificationId: string;
  incidentId: string;
}

export const noPush: PushSource = { subscribe: () => () => {} };

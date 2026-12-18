import type { NotificationChannel, NotificationType, PushTarget, Step } from "@ai-care/contracts";

// 알림 발송기 (명세 F-ESC-01 1번, F-NTF-02, 이슈 #102·#98).
// 긴급 워커는 `PUSH_SEND`를 꺼내 이 인터페이스로 보냅니다. 실제 FCM 발송 함수(#98)가 생기면 같은 인터페이스를 맞춰 꽂고,
// 중간발표 구현은 `createRecordingDispatcher`(기록 + 실시간 알림)입니다. 시험은 `createFakeDispatcher`를 씁니다.
// 발송기에는 알림 ID와 분류만 넘깁니다. 이름·주소 같은 문구는 `notifications` 행에만 있고 발송기는 읽지 않습니다.

export interface DispatchRequest {
  notificationId: string;
  type: NotificationType;
  channel: NotificationChannel;
  /** 체인 단계 발송에만 있습니다(06장 4). */
  step: Step | null;
  target: PushTarget;
  /** 받는 사람. 대상자 폰으로 가는 알림은 null */
  userId: string | null;
  /** 대상자 폰으로 가는 알림의 폰(`recipient_devices.id`, #170). 사용자에게 가는 알림은 null이거나 없습니다. */
  recipientDeviceId?: string | null;
  incidentId: string | null;
  /** 눌렀을 때 열 대상(06장 6). 일반 채널에만 싣습니다. 긴급 푸시의 `recipientId`는 보안 확인 전이라 싣지 않습니다. */
  reportId?: string | null;
  visitLogId?: string | null;
  recipientId?: string | null;
  traceId: string;
  /**
   * 푸시 데이터의 `ackToken`(그 알림 1건 전용, 명세 06장 6). 받는 사람이 있는 알림에만 있고 대상자 폰으로 가는 알림(`userId` null)에는 없습니다.
   * 토큰 값입니다. 로그·오류·`fail_reason`에 쓰지 않습니다. 서명 키가 없는 환경에서는 null입니다.
   */
  ackToken: string | null;
  /**
   * 바깥 처리기가 정한 마감(epoch ms). 발송기는 이 시각 전에 끝나야 합니다. FCM 발송기는 남은 시간을 자기 제한시간으로 씁니다.
   * 없으면 발송기의 설정값(`alert.fcm_timeout_sec`)을 씁니다.
   */
  deadlineAtMs?: number;
}

/**
 * 발송기가 요청을 받은 결과. `acceptedAt`은 FCM이 요청을 받은 시각(중간발표 구현에서는 발송기가 받은 시각)입니다.
 * 실패의 `error`는 `FCM_TIMEOUT`처럼 대문자 코드만 씁니다. 토큰·주소·문장은 넣지 않습니다(알림 행의 `fail_reason`에 그대로 남습니다).
 */
export type DispatchResult = { ok: true; acceptedAt: Date } | { ok: false; error: string };

export interface NotificationDispatcher {
  dispatch(request: DispatchRequest): Promise<DispatchResult>;
}

/** 발송기가 돌려준 오류 코드를 `fail_reason`에 넣어도 되는 모양으로 바꿉니다. 코드 모양이 아니면 일반 코드로 바꿉니다. */
export function safeFailReason(error: string): string {
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(error) ? error : "DISPATCH_FAILED";
}

import type { IncidentUpdatedPayload, LiveClosedReason, SkeletonFramePayload } from "@ai-care/contracts";

/** 사용자 WebSocket에서 받는 `INCIDENT_UPDATED`의 payload(명세 06장 5). 개인정보는 들어 있지 않습니다. */
export type IncidentUpdate = IncidentUpdatedPayload;

/** 실시간 열람을 서버가 닫을 때 받는 `LIVE_CLOSED`의 payload(명세 06장 5, contracts `LiveClosedPayload`). `reason`은 `TIME_OVER`·`INCIDENT_CLOSED`입니다. */
export interface LiveClosed {
  incidentId: string;
  reason: LiveClosedReason;
}

/** 구독한 사건에서 받은 실시간 좌표(`SKELETON_FRAME`, 명세 06장 5). 화면에만 쓰고 저장하지 않습니다. */
export type LiveFrame = SkeletonFramePayload;

/**
 * 서버가 밀어 주는 사건 변경을 받는 자리. 구독자가 하나라도 있는 동안 연결을 유지합니다.
 * 실제 서버는 `createWebSocketRealtime`, 서버가 붙기 전과 시험은 mock 서버가 이 모양을 맞춥니다.
 */
export interface RealtimeSource {
  subscribe(listener: (update: IncidentUpdate) => void): () => void;
  /**
   * 연결이 (다시) 인증될 때마다 부릅니다: `AUTH_RESULT`(`isOk` 참)를 받을 때(처음 연결, 끊겼다 다시 연결, 토큰을 바꿔 다시 `AUTH`). 지우는 함수를 돌려줍니다.
   * 끊긴 사이의 `INCIDENT_UPDATED`는 다시 오지 않으므로, 받는 쪽이 이때 서버 목록과 맞춥니다(명세 03 F-NTF-02 7번).
   */
  onAuthenticated(listener: () => void): () => void;
  /**
   * 서버가 실시간 열람을 닫았을 때(`LIVE_CLOSED`) 부릅니다. 지우는 함수를 돌려줍니다.
   * 서버는 그 사건 채널을 구독(`SUBSCRIBE`, #184)한 연결에만 보냅니다. 등록만으로는 연결을 열지 않습니다.
   */
  onLiveClosed(listener: (closed: LiveClosed) => void): () => void;
  /**
   * 사건 채널을 구독합니다(`SUBSCRIBE`, #184). `wsTicket`은 1회용이라 연결이 끊기면 쓸 수 없고, 다시 `AUTH`를 마친 뒤(`onAuthenticated`)
   * 새 티켓을 받아 다시 부릅니다. 인증 전에 부르면 인증이 끝난 뒤 보냅니다. 지우는 함수는 `UNSUBSCRIBE`를 보냅니다.
   * 구독이 있는 동안 연결을 유지합니다.
   */
  subscribeLive(incidentId: string, wsTicket: string): () => void;
  /** 이 사건 구독이 지금 연결에 살아 있는지. 연결이 끊겨 구독이 사라졌으면 거짓이라, 받는 쪽이 새 티켓으로 다시 구독할 때 봅니다. */
  isLiveSubscribed(incidentId: string): boolean;
  /** 구독한 사건의 실시간 좌표를 받습니다. 지우는 함수를 돌려줍니다. 등록만으로는 연결을 열지 않습니다. */
  onFrame(listener: (frame: LiveFrame) => void): () => void;
}

/** 연결하지 않는 구현(시험·서버 없는 실행에서 기본값) */
export const noRealtime: RealtimeSource = { subscribe: () => () => {}, onAuthenticated: () => () => {}, onLiveClosed: () => () => {}, subscribeLive: () => () => {}, isLiveSubscribed: () => false, onFrame: () => () => {} };

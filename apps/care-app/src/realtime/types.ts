import type { IncidentUpdatedPayload } from "@ai-care/contracts";

/** 사용자 WebSocket에서 받는 `INCIDENT_UPDATED`의 payload(명세 06장 5). 개인정보는 들어 있지 않습니다. */
export type IncidentUpdate = IncidentUpdatedPayload;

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
}

/** 연결하지 않는 구현(시험·서버 없는 실행에서 기본값) */
export const noRealtime: RealtimeSource = { subscribe: () => () => {}, onAuthenticated: () => () => {} };

import type { IncidentUpdatedPayload } from "@ai-care/contracts";

/** 사용자 WebSocket에서 받는 `INCIDENT_UPDATED`의 payload(명세 06장 5). 개인정보는 들어 있지 않습니다. */
export type IncidentUpdate = IncidentUpdatedPayload;

/**
 * 서버가 밀어 주는 사건 변경을 받는 자리. 구독자가 하나라도 있는 동안 연결을 유지합니다.
 * 실제 서버는 `createWebSocketRealtime`, 서버가 붙기 전과 시험은 mock 서버가 이 모양을 맞춥니다.
 */
export interface RealtimeSource {
  subscribe(listener: (update: IncidentUpdate) => void): () => void;
}

/** 연결하지 않는 구현(시험·서버 없는 실행에서 기본값) */
export const noRealtime: RealtimeSource = { subscribe: () => () => {} };

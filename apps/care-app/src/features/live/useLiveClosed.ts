import type { LiveClosedReason } from "@ai-care/contracts";
import { useEffect, useState } from "react";
import { useServices } from "../../session/SessionProvider.js";

/**
 * 이 사건의 실시간 열람을 서버가 닫았을 때(`LIVE_CLOSED`) 받은 사유. 받기 전이면 `null`입니다.
 * 서버는 사건 채널을 구독(`SUBSCRIBE`, #184)한 연결에만 보내므로, 구독 전에는 사건 상세나 열람 토큰 응답으로 닫힘을 압니다.
 * 사건이 바뀌면 지웁니다.
 */
export function useLiveClosed(incidentId: string): LiveClosedReason | null {
  const { realtime } = useServices();
  const [closed, setClosed] = useState<{ incidentId: string; reason: LiveClosedReason } | null>(null);
  useEffect(
    () =>
      realtime.onLiveClosed((message) => {
        if (message.incidentId === incidentId) setClosed({ incidentId, reason: message.reason });
      }),
    [realtime, incidentId],
  );
  return closed?.incidentId === incidentId ? closed.reason : null;
}

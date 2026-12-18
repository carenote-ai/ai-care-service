import { useCallback, useEffect, useRef, useState } from "react";
import { useServices } from "../../session/SessionProvider.js";
import { applyFrame, type LiveCamera } from "./skeletonView.js";

/**
 * 사건 채널을 구독하고 들어오는 좌표를 카메라별 마지막 좌표로 모읍니다(명세 03 F-LIVE-02, 이슈 #184). 좌표는 이 화면의 메모리에만 있고 저장하지 않습니다.
 * - `wsTicket`이 있는 동안 구독합니다. 티켓은 1회용이라 연결이 끊겼다 다시 인증되면(`onAuthenticated`) 구독이 사라지므로 `renewTicket`으로 새 티켓을 받아 다시 구독합니다.
 *   다시 연결하는 간격은 앱의 백오프 + 지터를 따릅니다(`websocketClient`).
 * - `LIVE_CLOSED`로 서버가 구독을 끊으면 좌표 받기를 멈춥니다(닫힘 표시는 `useLiveClosed`).
 */
export function useLiveSkeleton(incidentId: string, wsTicket: string | null, renewTicket: () => void) {
  const { realtime } = useServices();
  const [state, setState] = useState<{ incidentId: string; cameras: LiveCamera[] }>({ incidentId, cameras: [] });
  const [isConnected, setConnected] = useState(false);
  const renew = useRef(renewTicket);
  renew.current = renewTicket;

  // 티켓이 있는 동안 구독합니다. 열람 시간이 끝나기 전에 토큰을 다시 받아 티켓이 바뀌어도 이미 구독 중이면 그대로 둡니다(구독을 끊었다 다시 맺지 않음).
  const stopRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (wsTicket === null || realtime.isLiveSubscribed(incidentId)) return;
    stopRef.current = realtime.subscribeLive(incidentId, wsTicket);
    setConnected(true);
  }, [realtime, incidentId, wsTicket]);
  const hasTicket = wsTicket !== null;
  useEffect(() => {
    if (!hasTicket) return;
    return () => {
      stopRef.current?.();
      stopRef.current = null;
      setConnected(false);
    };
  }, [hasTicket, incidentId]);

  useEffect(
    () =>
      realtime.onFrame((frame) => {
        if (frame.incidentId !== incidentId) return;
        setState((prev) => ({ incidentId, cameras: applyFrame(prev.incidentId === incidentId ? prev.cameras : [], frame, Date.now()) }));
      }),
    [realtime, incidentId],
  );

  // 연결이 끊겼다 다시 인증됐는데 구독이 사라졌으면 새 티켓으로 다시 구독합니다.
  useEffect(
    () =>
      realtime.onAuthenticated(() => {
        if (hasTicket && !realtime.isLiveSubscribed(incidentId)) {
          setConnected(false);
          renew.current();
        }
      }),
    [realtime, incidentId, hasTicket],
  );

  const reset = useCallback(() => setState({ incidentId, cameras: [] }), [incidentId]);
  return { cameras: state.incidentId === incidentId ? state.cameras : [], isConnected, reset };
}

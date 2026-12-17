import { useEffect, useRef, useState } from "react";
import { ApiError, type CareApi, type EmergencyBandResponse } from "../../api/index.js";
import type { EmergencyBandTarget } from "../../push/emergencyBand.js";

/** "3분 전"이 분 단위라 1분마다 다시 그리고, 그때 사건이 끝났는지도 다시 묻습니다. 표시 단위에서 나온 값이라 설정값이 아닙니다. */
const MINUTE_MS = 60_000;

export interface EmergencyBandState {
  /** 서버가 준 가린 이름과 사건 시각. 보일 것이 없으면 `null`(띠를 그리지 않음) */
  band: EmergencyBandResponse | null;
  /** 지난 시간과 잠금 남은 시간을 셀 지금 시각(1분마다 바뀜) */
  nowMs: number;
}

/**
 * 로그인 전 긴급 띠의 내용(이슈 #127, 명세 02 F-AUTH-04 6번, 05장 `CM-010` 7번, 보안 확인 전).
 * - 그 알림의 `ackToken`으로 `GET /incidents/{id}/emergency-band`를 부릅니다. 토큰이 없으면 띠를 보이지 않습니다.
 * - 사건이 끝났으면(409 `INCIDENT_ALREADY_CLOSED`) 띠를 지우고 다시 묻지 않습니다. 토큰이 거절되거나(401) 다른 4xx도 같습니다.
 * - 서버에 닿지 못하면(네트워크, 5xx) 이미 받은 띠는 그대로 두고 다음에 다시 묻습니다.
 * - 1분마다, 그리고 앱이 다시 앞으로 올 때 다시 묻습니다. 띠를 본 것은 열람(`READ`)으로 보내지 않습니다.
 * - 이름이 든 응답이라 화면에 보이는 동안만 들고 있고 저장하지 않습니다.
 * `target`이 `null`이면 아무것도 부르지 않습니다.
 */
export function useEmergencyBand(target: EmergencyBandTarget | null | undefined, api: Pick<CareApi, "getEmergencyBand">): EmergencyBandState {
  const [band, setBand] = useState<EmergencyBandResponse | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const ended = useRef(false);

  useEffect(() => {
    if (!target) return;
    ended.current = false;
    let alive = true;
    let inFlight = false;
    const load = async () => {
      if (!alive || ended.current || inFlight) return;
      inFlight = true;
      try {
        const token = await target.ackToken();
        if (!alive) return;
        if (!token) {
          ended.current = true;
          setBand(null);
          return;
        }
        const data = await api.getEmergencyBand(target.incidentId, token);
        if (alive && !ended.current) {
          setNowMs(Date.now());
          setBand(data);
        }
      } catch (error) {
        if (!alive) return;
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
          ended.current = true;
          setBand(null);
        }
      } finally {
        inFlight = false;
      }
    };
    void load();
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
      void load();
    }, MINUTE_MS);
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      setNowMs(Date.now());
      void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [api, target]);

  return { band: target ? band : null, nowMs };
}

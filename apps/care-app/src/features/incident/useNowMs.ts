import { useEffect, useState } from "react";

/**
 * 1초마다 바뀌는 지금 시각(밀리초). 남은 시간 표시와 화면 전환에만 쓰고, 마감·열람 권한의 판단은 서버가 합니다(명세 06장 3-4).
 * `active`가 거짓이면 멈춥니다.
 */
export function useNowMs(active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

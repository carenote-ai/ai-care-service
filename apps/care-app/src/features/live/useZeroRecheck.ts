import { useEffect, useRef } from "react";

/**
 * 남은 시간이 0일 때 서버가 같은 만료 시각을 돌려주면(기기 시계가 서버보다 빠름) 다시 묻는 간격과 횟수.
 * 명세와 `config/detection.yaml`에 키가 없어 키를 지어내지 않고 상수로 둡니다(PR 본문 "확인이 필요한 점").
 */
export const ZERO_RECHECK_INTERVAL_MS = 5_000;
export const ZERO_RECHECK_MAX = 6;

/**
 * 남은 시간이 0이 되면 서버에 다시 묻습니다(`recheck`). 같은 만료 시각이 그대로 남아 있으면 `ZERO_RECHECK_INTERVAL_MS`마다,
 * 만료 시각마다 `ZERO_RECHECK_MAX`번까지 다시 묻습니다. 끝났는지는 서버 응답이 정합니다.
 */
export function useZeroRecheck(expiresAt: string | null, remainingSec: number | null, nowMs: number, recheck: () => void) {
  const checked = useRef<{ expiresAt: string; count: number; lastMs: number } | null>(null);
  const due = expiresAt !== null && remainingSec === 0;
  useEffect(() => {
    if (!due || expiresAt === null) return;
    const prev = checked.current?.expiresAt === expiresAt ? checked.current : null;
    if (prev && (prev.count >= ZERO_RECHECK_MAX || nowMs - prev.lastMs < ZERO_RECHECK_INTERVAL_MS)) return;
    checked.current = { expiresAt, count: (prev?.count ?? 0) + 1, lastMs: nowMs };
    recheck();
  }, [due, expiresAt, nowMs, recheck]);
}

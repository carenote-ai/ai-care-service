import { useRef } from "react";

/**
 * 남은 시간 고리의 비율(0~1). 서버가 한 단계의 전체 시간을 주지 않아, 이 마감을 처음 본 때의 남은 시간을 100%로 둡니다.
 * 고리는 꾸밈이고 남은 시간은 글자가 전합니다. 마감(`dueMs`)이 바뀌면(2차로 넘어감) 그때부터 다시 잽니다.
 * 긴급 창(`ST-010`)과 사건 목록(`ST-030`)이 함께 씁니다.
 */
export function useCountdownRatios(entries: ReadonlyArray<{ key: string; dueMs: number }>, nowMs: number): Map<string, number> {
  const totals = useRef(new Map<string, number>());
  const out = new Map<string, number>();
  for (const { key, dueMs } of entries) {
    const id = `${key}@${dueMs}`;
    if (!totals.current.has(id)) totals.current.set(id, Math.max(1000, dueMs - nowMs));
    out.set(key, Math.max(0, dueMs - nowMs) / totals.current.get(id)!);
  }
  return out;
}

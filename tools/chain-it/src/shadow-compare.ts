// 섀도 판정 행이 있는 사건과 없는 사건의 체인 진행을 견주는 순수 함수 (이슈 #203 완료 조건 5).
// 사건 이력(`incident_events`)의 종류 순서와 알림(`notifications`)의 종류·받는 사람별 건수가 같고,
// 감지 시각에서 잰 시각 차이가 허용 오차 안이어야 같다고 봅니다. 시각은 서버 시계로 기록된 값입니다.

export interface ChainEvent {
  kind: string;
  offsetMs: number;
}

export interface ChainNotice {
  type: string;
  userId: string | null;
  offsetMs: number;
}

export interface ChainTrace {
  events: ChainEvent[];
  notices: ChainNotice[];
}

/** 같은 각본을 두 번 돌릴 때 생기는 워커 점검 주기 차이를 받아 주는 값. 단계 대기(5초)보다 작게 둡니다. */
export const SHADOW_TOLERANCE_MS = 3_000;

export function compareChainTraces(without: ChainTrace, withRow: ChainTrace, toleranceMs = SHADOW_TOLERANCE_MS): string[] {
  const problems: string[] = [];
  const kinds = (t: ChainTrace) => t.events.map((e) => e.kind).join(" > ");
  if (kinds(without) !== kinds(withRow)) {
    problems.push(`사건 이력 순서가 다름: 판정 행 없음 [${kinds(without)}] / 있음 [${kinds(withRow)}]`);
  } else {
    without.events.forEach((event, i) => {
      const gap = Math.abs(event.offsetMs - withRow.events[i]!.offsetMs);
      if (gap > toleranceMs) {
        problems.push(`${event.kind} 시각 차이 ${(gap / 1000).toFixed(1)}초 (허용 ${(toleranceMs / 1000).toFixed(1)}초)`);
      }
    });
  }
  // 같은 시각에 만든 알림은 순서가 정해져 있지 않아, 종류·받는 사람별로 묶어 건수와 시각을 견줍니다.
  const group = (t: ChainTrace) => {
    const map = new Map<string, number[]>();
    for (const n of t.notices) map.set(`${n.type}:${n.userId ?? "-"}`, [...(map.get(`${n.type}:${n.userId ?? "-"}`) ?? []), n.offsetMs].sort((x, y) => x - y));
    return map;
  };
  const left = group(without);
  const right = group(withRow);
  if (without.notices.length === 0) {
    problems.push("판정 행 없는 사건에 알림이 없음");
  } else {
    for (const key of new Set([...left.keys(), ...right.keys()])) {
      const l = left.get(key) ?? [];
      const r = right.get(key) ?? [];
      if (l.length !== r.length) {
        problems.push(`알림 ${key} 건수가 다름: 판정 행 없음 ${l.length}건 / 있음 ${r.length}건`);
        continue;
      }
      l.forEach((offset, i) => {
        const gap = Math.abs(offset - r[i]!);
        if (gap > toleranceMs) problems.push(`알림 ${key} 시각 차이 ${(gap / 1000).toFixed(1)}초 (허용 ${(toleranceMs / 1000).toFixed(1)}초)`);
      });
    }
    const firstGap = Math.abs(Math.min(...without.notices.map((n) => n.offsetMs)) - Math.min(...withRow.notices.map((n) => n.offsetMs)));
    if (firstGap > toleranceMs) problems.push(`1차 알림 시각 차이 ${(firstGap / 1000).toFixed(1)}초 (허용 ${(toleranceMs / 1000).toFixed(1)}초)`);
  }
  return problems;
}

/** 기기 토큰·대상자 폰 토큰으로 부른 응답의 `meta.serverTime`. `ok(traceId, data, serverTimeMeta())`처럼 씁니다. (규약 5-3) */
export function serverTimeMeta(now: Date = new Date()): { serverTime: string } {
  return { serverTime: now.toISOString() };
}

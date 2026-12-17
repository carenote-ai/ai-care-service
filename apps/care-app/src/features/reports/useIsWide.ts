import { useSyncExternalStore } from "react";

/** PC 배치 기준 폭(명세 01장 10). 이 폭부터 본문과 근거를 좌우로 둡니다. */
const WIDE = "(min-width: 768px)";

export function useIsWide(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const media = window.matchMedia?.(WIDE);
      media?.addEventListener("change", onChange);
      return () => media?.removeEventListener("change", onChange);
    },
    () => window.matchMedia?.(WIDE).matches ?? false,
  );
}

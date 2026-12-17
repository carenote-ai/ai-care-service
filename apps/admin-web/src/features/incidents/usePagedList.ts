import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { isForbidden } from "../../api/index.js";

/** 커서 목록 한 쪽 */
export interface PagedResult<T> {
  items: T[];
  nextCursor: string | null;
}

export type PagedList<T> =
  | { kind: "loading" }
  | { kind: "error" }
  | { kind: "forbidden" }
  | { kind: "ready"; items: T[]; nextCursor: string | null; loadingMore: boolean; moreError: boolean };

/**
 * 커서 목록의 처음 불러오기·더 보기·새로 고침(`AD-060`~`AD-062` 공통). `fetchPage`가 바뀌면(필터 변경) 처음부터 다시 받습니다.
 * 늦게 온 응답이 새 목록을 덮지 않게 세대 번호로 버립니다. 같은 ID의 줄은 한 번만 둡니다.
 * `refresh({ quiet: true })`는 지금 목록을 둔 채 첫 쪽만 다시 받아 새 줄을 앞에 붙이고, 이미 있는 줄은 새 값으로 바꿉니다(실패하면 그대로 둠).
 */
export function usePagedList<T extends { id: string }>(fetchPage: (cursor: string | null) => Promise<PagedResult<T>>) {
  const [list, setList] = useState<PagedList<T>>({ kind: "loading" });
  const generation = useRef(0);
  /**
   * 지금 화면의 목록. 더 보기의 커서와, 조용한 새로 고침이 "새로 생긴 줄"을 가릴 때 씁니다.
   * 화면에 그려지는 것과 같은 때(`useLayoutEffect`) 맞춥니다. `useEffect`면 느린 기기에서 첫 쪽이 보인 직후 누른 "더 보기"가
   * 아직 "불러오는 중"인 값을 읽고 아무 일도 하지 않습니다.
   */
  const shown = useRef<PagedList<T>>(list);
  useLayoutEffect(() => {
    shown.current = list;
  }, [list]);

  const reload = useCallback(async () => {
    const gen = ++generation.current;
    setList({ kind: "loading" });
    try {
      const page = await fetchPage(null);
      if (gen !== generation.current) return;
      setList({ kind: "ready", items: page.items, nextCursor: page.nextCursor, loadingMore: false, moreError: false });
    } catch (error) {
      if (gen !== generation.current) return;
      setList(isForbidden(error) ? { kind: "forbidden" } : { kind: "error" });
    }
  }, [fetchPage]);

  useEffect(() => {
    void reload();
    return () => {
      generation.current += 1;
    };
  }, [reload]);

  const loadMore = useCallback(async () => {
    const gen = generation.current;
    const now = shown.current;
    if (now.kind !== "ready" || !now.nextCursor || now.loadingMore) return;
    const cursor = now.nextCursor;
    shown.current = { ...now, loadingMore: true };
    setList((latest) => (latest.kind === "ready" ? { ...latest, loadingMore: true, moreError: false } : latest));
    try {
      const page = await fetchPage(cursor);
      if (gen !== generation.current) return;
      setList((latest) => {
        if (latest.kind !== "ready") return latest;
        const known = new Set(latest.items.map((item) => item.id));
        return { ...latest, items: [...latest.items, ...page.items.filter((item) => !known.has(item.id))], nextCursor: page.nextCursor, loadingMore: false, moreError: false };
      });
    } catch {
      if (gen !== generation.current) return;
      setList((latest) => (latest.kind === "ready" ? { ...latest, loadingMore: false, moreError: true } : latest));
    }
  }, [fetchPage]);

  /** 첫 쪽만 조용히 다시 받습니다. 새로 생긴 줄의 ID를 돌려줍니다(없거나 실패하면 빈 배열). */
  const refreshQuietly = useCallback(async (): Promise<string[]> => {
    const gen = generation.current;
    try {
      const page = await fetchPage(null);
      if (gen !== generation.current) return [];
      const now = shown.current;
      if (now.kind !== "ready") return [];
      const before = new Set(now.items.map((item) => item.id));
      const added = page.items.filter((item) => !before.has(item.id)).map((item) => item.id);
      setList((latest) => {
        if (latest.kind !== "ready") return latest;
        const fresh = new Map(page.items.map((item) => [item.id, item]));
        const known = new Set(latest.items.map((item) => item.id));
        return { ...latest, items: [...page.items.filter((item) => !known.has(item.id)), ...latest.items.map((item) => fresh.get(item.id) ?? item)] };
      });
      return added;
    } catch {
      return [];
    }
  }, [fetchPage]);

  return { list, reload, loadMore, refreshQuietly };
}

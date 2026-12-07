import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { useServices, useSession } from "../../session/SessionProvider.js";
import { toListQuery, filtersKey, type IncidentFilters } from "./filters.js";

/**
 * 한 번에 받는 건수. 명세 03 F-INC-05 "20건씩 불러옵니다"(규약 5-3 `limit=20`)가 정한 값인데
 * `config/detection.yaml`에 이 값의 키가 없어 키를 지어내지 않고 상수로 둡니다(PR 본문 "명세에 없는 가정").
 */
export const INCIDENT_LIST_PAGE_SIZE = 20;

/**
 * 목록 쿼리의 키. 계정이 다르면 다른 칸이라, 로그아웃·계정 전환 뒤에 늦게 온 응답이 다음 계정의 화면에 섞이지 않습니다.
 * 거르기가 다르면 다른 목록입니다.
 */
export function incidentListKey(accountId: string, filters: IncidentFilters) {
  return ["incidentList", accountId, ...filtersKey(filters)] as const;
}

/**
 * 사건 목록(`GET /incidents`)을 커서로 20건씩 받습니다. `INCIDENT_UPDATED`를 받으면(사건이 생기거나 상태가 바뀌면)
 * 새로 고침 없이 받아 온 쪽들을 다시 받습니다. 다시 받는 동안과 실패했을 때도 이미 받은 줄은 그대로 보입니다.
 */
export function useIncidentList(filters: IncidentFilters) {
  const { api, realtime } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const accountId = me?.id ?? "";
  const query = useInfiniteQuery({
    queryKey: incidentListKey(accountId, filters),
    queryFn: ({ pageParam }) =>
      api.listIncidents({ ...toListQuery(filters, Date.now()), limit: INCIDENT_LIST_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: accountId !== "",
  });
  useEffect(
    () => realtime.subscribe(() => void queryClient.invalidateQueries({ queryKey: ["incidentList", accountId] })),
    [realtime, queryClient, accountId],
  );
  return query;
}

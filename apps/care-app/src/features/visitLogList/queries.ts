import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useServices, useSession } from "../../session/SessionProvider.js";
import { filtersKey, toListQuery, type VisitLogFilters } from "./filters.js";

/**
 * 한 번에 받는 건수. 규약 5-3 `limit=20`이 정한 값인데 `config/detection.yaml`에 이 값의 키가 없어
 * 키를 지어내지 않고 상수로 둡니다(PR 본문 "명세에 없는 가정").
 */
export const VISIT_LOG_LIST_PAGE_SIZE = 20;

/**
 * 목록 쿼리의 키. 앞 두 칸이 기록 상세와 같은(`visit-logs`, 계정) 묶음이라 저장·수정·취소 뒤 `["visit-logs"]`를 다시 받을 때 함께 갱신됩니다.
 * 계정이 다르면 다른 칸이라, 계정 전환 뒤에 늦게 온 응답이 다음 계정의 화면에 섞이지 않습니다.
 */
export function visitLogListKey(accountId: string, filters: VisitLogFilters) {
  return ["visit-logs", accountId, "list", ...filtersKey(filters)] as const;
}

/** 안부확인 목록(`GET /visit-logs`)을 커서로 20건씩 받습니다. */
export function useVisitLogList(filters: VisitLogFilters) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useInfiniteQuery({
    queryKey: visitLogListKey(accountId, filters),
    queryFn: ({ pageParam }) =>
      api.listVisitLogs({ ...toListQuery(filters, new Date()), limit: VISIT_LOG_LIST_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: accountId !== "",
  });
}

/**
 * 대상자로 거르는 칸에 쓸 배정 대상자 전부. 홈의 `useRecipientDashboard`는 서버의 첫 20명만 받으므로 따로 끝까지 받습니다.
 * 키는 `["recipients", …]` 묶음이라 저장·수정·취소 뒤 홈과 함께 다시 받습니다.
 */
export function useRecipientOptions() {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({ queryKey: ["recipients", "options", accountId], queryFn: () => api.listAllDashboardRecipients(), enabled: accountId !== "" });
}

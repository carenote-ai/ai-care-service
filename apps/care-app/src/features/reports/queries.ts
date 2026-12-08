import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServices, useSession } from "../../session/SessionProvider.js";

/** 한 번에 받는 건수. 규약 5-3 `limit=20`. `config/detection.yaml`에 이 값의 키가 없어 키를 지어내지 않고 상수로 둡니다. */
export const REPORT_LIST_PAGE_SIZE = 20;

/** 계정이 다르면 다른 칸이라, 로그아웃·계정 전환 뒤에 늦게 온 응답이 다음 계정의 화면에 섞이지 않습니다. */
export const reportListKey = (accountId: string) => ["reportList", accountId] as const;
export const reportKey = (accountId: string, reportId: string) => ["report", accountId, reportId] as const;

/** 검토 대기 목록(`GET /reports?status=PENDING_REVIEW`). 이상 소견 건이 위로 오는 정렬은 서버가 합니다. */
export function useReportList() {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useInfiniteQuery({
    queryKey: reportListKey(accountId),
    queryFn: ({ pageParam }) => api.listReports({ status: "PENDING_REVIEW", limit: REPORT_LIST_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: accountId !== "",
  });
}

export function useReport(reportId: string) {
  const { api } = useServices();
  const { me } = useSession();
  const accountId = me?.id ?? "";
  return useQuery({ queryKey: reportKey(accountId, reportId), queryFn: () => api.getReport(reportId), enabled: accountId !== "" });
}

/** 승인. 성공하면 목록을 다시 받고(그 보고서가 빠집니다), 어떤 결과든 이 보고서의 상태를 다시 받습니다. */
export function useApproveReport(reportId: string) {
  const { api } = useServices();
  const { me } = useSession();
  const queryClient = useQueryClient();
  const accountId = me?.id ?? "";
  return useMutation({
    mutationFn: () => api.approveReport(reportId),
    onSettled: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: reportListKey(accountId) }),
        queryClient.invalidateQueries({ queryKey: reportKey(accountId, reportId) }),
      ]);
    },
  });
}
